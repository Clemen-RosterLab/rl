import { readJson, writeJson } from "../common.js";
import fs from "node:fs";
import path from "node:path";
import { captureSnapshot, changedFiles, reviewGit } from "../review-git.js";
import { isExcludedUntrackedPath } from "../core/protected-paths.js";

import { reviewFileCategory } from "../review-live-files.js";

export function countsAsLogic(file: string): boolean {
  if (
    reviewFileCategory(file) !== undefined ||
    /(^|\/)(__tests__|tests?|specs?|fixtures|__fixtures__|testdata|docs)(\/|$)/i.test(
      file,
    ) ||
    /(?:[._-](?:test|tests|spec)|_test\.go)(?:\.|$)/i.test(file) ||
    /(?:^|\/)test_[^/]+\.py$/i.test(file) ||
    /(?:Test|Tests|Spec)\.(?:cs|java|kt|scala|swift)$/.test(file)
  )
    return false;
  return !/\.(?:css|scss|sass|less|styl|jsonc?|jsonl|ya?ml|toml|lock|mdx?|rst|txt|csv|tsv|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|snap|map|html?|xml)$/i.test(
    file,
  );
}

export function workloadLines(cwd: string, base: string, tree: string) {
  // A rename across the logic/exempt boundary must count each side by its own path.
  return changedFiles(cwd, base, tree, { detectRenames: false }).reduce(
    (sum, file) =>
      countsAsLogic(file.path)
        ? sum + (file.additions ?? 0) - (file.deletions ?? 0)
        : sum,
    0,
  );
}

function checkoutTree(root: string, cwd: string, base: string) {
  reviewGit(root, [
    "clone",
    "--quiet",
    "--shared",
    "--no-checkout",
    "--",
    root,
    cwd,
  ]);
  reviewGit(cwd, ["read-tree", "--reset", "-u", base]);
}

function treePatch(cwd: string, from: string, to: string) {
  return reviewGit(cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--binary",
    "--full-index",
    "--no-renames",
    from,
    to,
    "--",
  ]);
}

export function draftWorkspace(
  root: string,
  directory: string,
  resume = false,
  legacyBase?: string,
) {
  const source = captureSnapshot(root);
  if (!source.stable || source.conflicts.length)
    throw new Error(
      "Resolve unstable or conflicted checkout before starting sniperflow",
    );
  const manifest = path.join(directory, "baseline.json");
  const identity = {
    branch: source.branch,
    head: source.head,
    fingerprint: source.fingerprint,
    base: source.worktreeTree,
  };
  const base = source.worktreeTree;
  let cwd = path.join(directory, "draft");
  if (resume && fs.existsSync(manifest)) {
    const saved = readJson(manifest);
    if (Object.entries(identity).some(([key, value]) => saved[key] !== value))
      throw new Error(
        "Source checkout changed since this run started. Restore its original state before resuming.",
      );
    if (saved.recovered === true) cwd = path.join(directory, "recovered-draft");
    const snapshot = captureSnapshot(cwd);
    if (
      !snapshot.stable ||
      snapshot.conflicts.length ||
      !snapshot.complete ||
      snapshot.worktreeTree !== reviewGit(cwd, ["write-tree"]).trim()
    )
      throw new Error(
        "Saved draft has unmerged local changes. Preserve or reconcile them before resuming.",
      );
  } else if (resume && fs.existsSync(cwd)) {
    if (legacyBase !== base)
      throw new Error(
        "This older draft requires --baseline <original tree ID> matching the current source worktree.",
      );
    const legacy = captureSnapshot(cwd);
    if (!legacy.stable || !legacy.complete || legacy.conflicts.length)
      throw new Error(
        "Cannot safely import an incomplete or conflicted legacy draft",
      );
    const paths = reviewGit(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      legacy.worktreeTree,
      "--",
    ])
      .split("\0")
      .filter(Boolean);
    if (paths.some(isExcludedUntrackedPath))
      throw new Error(
        "Legacy draft changes protected paths; inspect it before recovery",
      );
    const recovered = path.join(directory, "recovered-draft");
    checkoutTree(cwd, recovered, legacy.worktreeTree);
    cwd = recovered;
    writeJson(manifest, { ...identity, recovered: true });
  } else {
    if (resume) throw new Error("Saved Sniperflow draft is missing");
    checkoutTree(root, cwd, base);
    writeJson(manifest, identity);
  }
  const tree = () => reviewGit(cwd, ["write-tree"]).trim();
  return {
    cwd,
    base,
    tree,
    writerCheckout(slot: number) {
      const start = tree();
      const writer = fs.mkdtempSync(path.join(directory, `writer-${slot}-`));
      checkoutTree(cwd, writer, start);
      // Give git diff HEAD and writer-created commits the actual assignment baseline.
      const head = reviewGit(writer, [
        "-c",
        "user.name=rl",
        "-c",
        "user.email=rl@localhost",
        "commit-tree",
        start,
        "-p",
        "HEAD",
        "-m",
        "Sniperflow assignment baseline",
      ]).trim();
      reviewGit(writer, ["update-ref", "HEAD", head]);
      return {
        cwd: writer,
        patch(reported: string) {
          reviewGit(writer, ["add", "-A"]);
          const edited = reviewGit(writer, ["write-tree"]).trim();
          if (edited === start) return reported;
          if (reported.trim()) {
            const index = path.join(writer, ".git", "reported-index");
            reviewGit(writer, ["read-tree", start], undefined, index);
            reviewGit(
              writer,
              ["apply", "--cached", "--whitespace=nowarn", "-"],
              reported,
              index,
            );
            if (
              reviewGit(writer, ["write-tree"], undefined, index).trim() !==
              edited
            )
              throw new Error(
                "Writer's reported patch differs from its on-disk edits",
              );
          }
          return treePatch(writer, start, edited);
        },
      };
    },
    applyWriter(diff: string, files: string[]) {
      if (!diff.trim()) return;
      const index = path.join(directory, "candidate-index");
      const before = tree();
      try {
        reviewGit(cwd, ["read-tree", before], undefined, index);
        reviewGit(
          cwd,
          ["apply", "--cached", "--whitespace=nowarn", "-"],
          diff,
          index,
        );
        const after = reviewGit(cwd, ["write-tree"], undefined, index).trim();
        const touched = reviewGit(cwd, [
          "diff",
          "--no-renames",
          "--name-only",
          "-z",
          before,
          after,
          "--",
        ])
          .split("\0")
          .filter(Boolean);
        for (const file of touched) {
          if (!files.includes(file) || isExcludedUntrackedPath(file))
            throw new Error(
              "Writer changed an unassigned or protected path: " + file,
            );
        }
        reviewGit(cwd, ["read-tree", "-u", "-m", before, after]);
      } finally {
        fs.rmSync(index, { force: true });
      }
    },
    deliver(checkDeadline = () => {}) {
      const current = captureSnapshot(root);
      if (
        !current.stable ||
        current.branch !== source.branch ||
        current.head !== source.head ||
        current.fingerprint !== source.fingerprint
      )
        throw new Error(
          "The source checkout changed during sniperflow. Accepted draft is available in " +
            cwd,
        );
      const diff = treePatch(cwd, base, tree());
      checkDeadline();
      if (diff) reviewGit(root, ["apply", "--whitespace=nowarn", "-"], diff);
    },
  };
}
