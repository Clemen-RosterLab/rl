import { flushJournals } from "./session-journal.js";
import fs from "node:fs";
import path from "node:path";
import {
  args,
  canonical,
  execute,
  git,
  inside,
  locked,
  message,
  pooled,
  required,
} from "./common.js";
import { UsageError } from "./errors.js";
import {
  assertReady,
  GIT_WORKFLOW_DIRECTORY,
  GIT_WORKFLOW_LOCK,
} from "./git-safety.js";
import { resolveBaseRef } from "./git/base.js";
import { type Candidate, candidates, select } from "./picker.js";
import { worktrees } from "./repos.js";
import { Store } from "./store.js";

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = args(
    argv,
    ["repo", "state-dir", "base-dir", "jobs", "default-base"],
    ["dry-run", "force"],
  );

  const jobs = Number(values.jobs ?? 4);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) {
    throw new UsageError("jobs must be an integer from 1 to 32");
  }

  const repo = canonical(required(values, "repo"));
  const base = canonical(required(values, "base-dir"));
  const defaultBase = String(values["default-base"] ?? "origin/test");
  const registered = worktrees(repo);
  const items = new Map<string, Candidate>();
  for (const item of candidates(repo, base)) {
    items.set(item.name, item);
  }

  let names = positionals;
  if (names.length === 0) {
    const picked = await select(
      new Store(repo, required(values, "state-dir")),
      [...items.values()],
      defaultBase,
      true,
    );
    names = picked.map((item) => item.name);
  }

  names = [...new Set(names)];
  if (names.length === 0) {
    return 0;
  }

  const unknown = names.filter((name) => !items.has(name));
  if (unknown.length > 0) {
    throw new Error(`Not registered managed worktrees: ${unknown.join(", ")}`);
  }

  const selected = names.map((name) => items.get(name)!);
  for (const item of selected) {
    if (
      registered.some((other) => inside(canonical(other.worktree), item.path))
    ) {
      throw new Error(
        `${item.name} contains another registered worktree; delete its children first`,
      );
    }
  }

  for (const item of selected) {
    const label = values["dry-run"] ? "Would delete" : "Selected";
    const lockNote = item.locked ? " [locked: will be skipped]" : "";
    console.log(
      `${label}: ${item.name} [branch: ${item.branch || "(detached)"}]${lockNote}`,
    );
  }
  if (values["dry-run"]) {
    return 0;
  }

  const store = new Store(repo, required(values, "state-dir"));
  const previousCwd = process.cwd();

  return locked(
    path.join(store.root, GIT_WORKFLOW_DIRECTORY),
    GIT_WORKFLOW_LOCK,
    async () => {
      const savedRecords = await store.locked(() => store.records());
      const baseByWorktree = new Map(
        savedRecords
          .filter(([, instance]) => instance.status === "active")
          .map(([, instance]) => [instance.worktree, instance.baseBranch]),
      );

      try {
        process.chdir(repo);
        console.log(
          `Removing ${selected.length} workspace(s), up to ${jobs} at a time...`,
        );

        const removed: Candidate[] = [];
        const failed: Candidate[] = [];

        await pooled(selected, jobs, async (item) => {
          try {
            const current = worktrees(repo).find(
              (entry) => canonical(entry.worktree) === item.path,
            );
            if (
              !current ||
              (current.branch ?? "").replace(/^refs\/heads\//, "") !==
                item.branch
            ) {
              throw new Error("Workspace branch changed; inspect it and retry");
            }
            if (!values.force && !item.branch) {
              throw new Error(
                "Detached workspace may contain unmerged commits; inspect it or use --force",
              );
            }
            if (!values.force) {
              assertReady(item.path, true, item.branch);
            }

            if (!values.force && item.branch) {
              const upstream = git(
                repo,
                "for-each-ref",
                "--format=%(upstream)",
                `refs/heads/${item.branch}`,
              );
              // Pushing a feature branch sets upstream to `refs/remotes/origin/<branch>`;
              // never mistake a branch's own pushed tracking ref for integration into base.
              const isSelfRemoteUpstream =
                upstream === `refs/remotes/origin/${item.branch}`;
              let integrationTarget =
                upstream && !isSelfRemoteUpstream ? upstream : undefined;

              if (!integrationTarget) {
                const configuredBase = baseByWorktree.get(item.path);
                const resolvedBase = configuredBase
                  ? resolveBaseRef(repo, configuredBase)
                  : null;
                integrationTarget = resolvedBase?.oid ?? "HEAD";
              }

              const merged = await execute(
                [
                  "git",
                  "-C",
                  repo,
                  "merge-base",
                  "--is-ancestor",
                  `refs/heads/${item.branch}`,
                  integrationTarget,
                ],
                repo,
              );
              if (merged.code !== 0) {
                throw new Error(
                  "Branch has unmerged commits; merge it first or use --force",
                );
              }
            }

            const record = savedRecords.find(
              ([, data]) =>
                data.status === "active" && data.worktree === item.path,
            );
            if (record)
              await store.locked(() => {
                flushJournals(store, record[1]);
                store.flushNotes(...record);
              });
            const result = await execute(
              [
                "git",
                "-C",
                repo,
                "worktree",
                "remove",
                ...(values.force ? ["--force"] : []),
                item.path,
              ],
              repo,
            );
            if (result.code !== 0) {
              throw new Error(result.stderr.trim());
            }

            removed.push(item);
            console.log(`Removed worktree: ${item.name}`);
          } catch (error) {
            failed.push(item);
            console.error(`Failed: ${item.name}: ${message(error)}`);
          }
        });

        await store.locked(() =>
          store.archiveWorktrees(removed.map((item) => item.path)),
        );

        let cleanupFailed = false;
        const branches = [
          ...new Set(removed.map((item) => item.branch).filter(Boolean)),
        ];
        if (branches.length > 0) {
          const result = await execute(
            [
              "git",
              "-C",
              repo,
              "branch",
              values.force ? "-D" : "-d",
              "--",
              ...branches,
            ],
            repo,
          );
          process.stdout.write(result.stdout);
          if (result.code !== 0) {
            cleanupFailed = true;
            console.error(
              `Some worktrees were removed but local branch cleanup failed:\n${result.stderr.trim()}`,
            );
          }
        }

        if (removed.length > 0) {
          const result = await execute(
            ["git", "-C", repo, "worktree", "prune"],
            repo,
          );
          if (result.code !== 0) {
            cleanupFailed = true;
            console.error(`Worktree pruning failed: ${result.stderr.trim()}`);
          }
        }

        console.log(
          `Removed ${removed.length} worktree(s); failed ${failed.length}. Saved documentation and session history retained.`,
        );
        return failed.length > 0 || cleanupFailed ? 1 : 0;
      } finally {
        if (fs.existsSync(previousCwd)) {
          process.chdir(previousCwd);
        }
      }
    },
  );
}
