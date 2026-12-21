import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Workspace, read, readJson, write } from "./helpers.js";

function fixture(t: TestContext) {
  const w = new Workspace(t);
  const remote = path.join(w.root, "origin.git");
  w.command(["git", "init", "--bare", "-q", remote]);
  w.git(w.repo, "remote", "add", "origin", remote);
  w.git(w.repo, "push", "-qu", "origin", "develop");
  const writer = path.join(w.root, "remote writer");
  w.command(["git", "clone", "-q", "-b", "develop", remote, writer]);
  const commit = (root: string, file: string, content = file) => {
    write(path.join(root, file), content);
    w.git(root, "add", file);
    w.git(root, "commit", "-qm", file);
    return w.git(root, "rev-parse", "HEAD");
  };
  const prs: Record<string, string> = {
    "feature/a": "develop",
    "feature/b": "develop",
  };
  const setPr = (branch: string, base: string) => {
    prs[branch] = base;
    w.env.SYNC_PRS = JSON.stringify(prs);
  };
  setPr("feature/a", "develop");
  w.git(w.repo, "push", "origin", "feature/a", "feature/b");
  delete w.env.RL_PR_OFFLINE;
  w.env.SYNC_REAL_GIT = w.command(["which", "git"]).stdout.trim();
  const gitShim = path.join(w.bin, "git");
  write(
    gitShim,
    `#!/bin/sh
case "$*" in
  *"remote get-url origin") echo git@github.com:example/project.git ;;
  *) exec "$SYNC_REAL_GIT" "$@" ;;
esac
`,
  );
  fs.chmodSync(gitShim, 0o755);
  w.stub(
    "gh",
    `
const args = process.argv.slice(2);
const branch = args.find(a => a.startsWith("head=example:"))?.slice("head=example:".length);
if (!branch || !args.includes("state=open") || !args.includes("repos/example/project/pulls")) process.exit(1);
const base = JSON.parse(process.env.SYNC_PRS)[branch];
const repo = {full_name:"example/project"};
console.log(JSON.stringify(base ? [{state:"open",head:{repo,ref:branch},base:{repo,ref:base}}] : []));
`,
  );
  const sync = (args: string[] = [], ok = true) =>
    JSON.parse(w.rl(["sync", ...args, "--json"], { cwd: w.repo, ok }).stdout);
  return { w, remote, writer, commit, setPr, sync };
}

test("sync fetches once and merges each open PR base locally, preferring refreshed origin over stale local bases", (t) => {
  const { w, remote, writer, commit, setPr, sync } = fixture(t);
  setPr("feature/a", "develop");
  const aHead = commit(w.a, "feature-a.txt");
  w.git(writer, "checkout", "-qb", "release");
  const release = commit(writer, "release.txt");
  w.git(writer, "push", "-qu", "origin", "release");
  setPr("feature/b", "release");
  w.git(writer, "checkout", "-q", "develop");
  const develop = commit(writer, "latest.txt");
  w.git(writer, "push", "-q", "origin", "develop");
  const mainBefore = w.git(w.repo, "rev-parse", "HEAD");
  const report = sync();
  assert.deepEqual(
    report.fetches.map((row: { status: string }) => row.status),
    ["fetched"],
  );
  assert.deepEqual(
    report.results.map((row: { status: string }) => row.status),
    ["updated", "updated"],
  );
  assert.equal(report.results[0].base, "origin/develop");
  assert.equal(report.results[1].base, "origin/release");
  assert.equal(w.git(w.a, "merge-base", "HEAD", develop), develop);
  assert.equal(w.git(w.a, "merge-base", "HEAD", aHead), aHead);
  assert.equal(w.git(w.b, "rev-parse", "HEAD"), release);
  assert.equal(w.git(w.repo, "rev-parse", "HEAD"), mainBefore);
  assert.equal(w.git(remote, "rev-parse", "refs/heads/develop"), develop);
  assert.equal(w.git(remote, "rev-parse", "feature/a"), mainBefore);
  const unchanged = sync();
  assert.equal(unchanged.summary["up-to-date"], 2);
});

test("dry run fetches new refs and reports pending merges without changing either worktree", (t) => {
  const { w, writer, commit, sync } = fixture(t);
  const before = [
    w.git(w.a, "rev-parse", "HEAD"),
    w.git(w.b, "rev-parse", "HEAD"),
  ];
  const latest = commit(writer, "new-base.txt");
  w.git(writer, "push", "-q", "origin", "develop");
  assert.notEqual(w.git(w.repo, "rev-parse", "origin/develop"), latest);
  const report = sync(["--dry-run"]);
  assert.equal(report.dryRun, true);
  assert.equal(report.summary["would-update"], 2);
  assert.equal(w.git(w.repo, "rev-parse", "origin/develop"), latest);
  assert.deepEqual(
    [w.git(w.a, "rev-parse", "HEAD"), w.git(w.b, "rev-parse", "HEAD")],
    before,
  );
  assert.ok(!fs.existsSync(path.join(w.a, "new-base.txt")));
  assert.ok(!fs.existsSync(path.join(w.b, "new-base.txt")));
});

test("conflicts are reported and aborted while independent workspaces continue syncing", (t) => {
  const { w, writer, commit, sync } = fixture(t);
  commit(w.a, "same.txt", "feature version\n");
  const before = w.git(w.a, "rev-parse", "HEAD");
  const latest = commit(writer, "same.txt", "base version\n");
  w.git(writer, "push", "-q", "origin", "develop");
  const report = sync([], false);
  assert.equal(report.summary.conflict, 1);
  assert.equal(report.summary.updated, 1);
  assert.deepEqual(report.results[0].conflicts, ["same.txt"]);
  assert.equal(w.git(w.a, "rev-parse", "HEAD"), before);
  assert.equal(read(path.join(w.a, "same.txt")), "feature version\n");
  assert.equal(w.git(w.a, "status", "--porcelain"), "");
  assert.ok(
    !fs.existsSync(w.git(w.a, "rev-parse", "--git-path", "MERGE_HEAD")),
  );
  assert.equal(w.git(w.b, "rev-parse", "HEAD"), latest);
});

test("dirty, locked, busy and branch-switched worktrees are skipped without stashing or changing them", (t) => {
  const { w, writer, commit, sync } = fixture(t);
  const locked = w.managed("locked");
  w.git(w.repo, "worktree", "lock", locked);
  const busy = w.managed("busy");
  const missing = w.managed("missing");
  const missingHead = w.git(missing, "rev-parse", "HEAD");
  fs.rmSync(missing, { recursive: true });
  const switched = w.managed("switched");
  w.git(switched, "checkout", "-qb", "replacement");
  const marker = w.git(busy, "rev-parse", "--git-path", "CHERRY_PICK_HEAD");
  write(marker, w.git(busy, "rev-parse", "HEAD"));
  write(path.join(w.a, "keep.txt"), "uncommitted changes");
  const heads = [w.a, locked, busy, switched].map((root) =>
    w.git(root, "rev-parse", "HEAD"),
  );
  commit(writer, "new-base.txt");
  w.git(writer, "push", "-q", "origin", "develop");
  const report = sync([], false);
  assert.equal(report.summary.skipped, 5);
  assert.equal(report.summary.updated, 1);
  assert.match(
    report.results.find((row: { branch: string }) => row.branch === "feature/a")
      .detail,
    /dirty/,
  );
  assert.match(
    report.results.find((row: { branch: string }) => row.branch === "locked")
      .detail,
    /locked/,
  );
  assert.match(
    report.results.find((row: { branch: string }) => row.branch === "busy")
      .detail,
    /operation.*progress/,
  );
  assert.match(
    report.results.find((row: { branch: string }) => row.branch === "switched")
      .detail,
    /branch/,
  );
  assert.deepEqual(
    [w.a, locked, busy, switched].map((root) =>
      w.git(root, "rev-parse", "HEAD"),
    ),
    heads,
  );
  assert.equal(read(path.join(w.a, "keep.txt")), "uncommitted changes");
  assert.equal(w.git(w.repo, "stash", "list"), "");
  assert.ok(fs.existsSync(marker));
  assert.equal(w.git(w.repo, "rev-parse", "refs/heads/missing"), missingHead);
});

test("a failed fetch stops all merges and a deleted remote base never falls back to a stale local branch", (t) => {
  const { w, writer, remote, commit, sync, setPr } = fixture(t);
  const latest = commit(writer, "new-base.txt");
  w.git(writer, "push", "-q", "origin", "develop");
  w.git(w.repo, "fetch", "-q", "origin");
  const before = w.git(w.a, "rev-parse", "HEAD");
  w.git(
    w.repo,
    "remote",
    "set-url",
    "origin",
    path.join(w.root, "missing.git"),
  );
  const failed = sync([], false);
  assert.equal(failed.fetches[0].status, "failed");
  assert.equal(failed.summary.failed, 2);
  assert.equal(w.git(w.a, "rev-parse", "HEAD"), before);
  w.git(w.repo, "remote", "set-url", "origin", remote);
  w.git(w.repo, "branch", "retired", latest);
  w.git(w.repo, "update-ref", "refs/remotes/origin/retired", latest);
  setPr("feature/a", "retired");
  const missing = sync([], false);
  assert.equal(missing.summary.failed, 1);
  assert.equal(missing.summary.updated, 1);
  assert.match(
    missing.results[0].detail,
    /Branch unavailable: origin\/retired/,
  );
  assert.equal(w.git(w.a, "rev-parse", "HEAD"), before);
});

test("sync includes only active owned workspaces in the selected repository, and explicit names restrict the batch", (t) => {
  const { w, writer, commit, sync } = fixture(t);
  const unowned = path.join(w.root, "unowned");
  w.git(w.repo, "worktree", "add", "-qb", "unowned", unowned);
  const mainRecord = w.rl(["setup", "adopt"], { cwd: w.repo });
  assert.equal(mainRecord.status, 0);
  const deleted = w.managed("archived");
  const recordFile = path.join(
    w.status(deleted).stateDirectory,
    "instance.json",
  );
  const data = readJson(recordFile);
  data.status = "deleted";
  write(recordFile, JSON.stringify(data));
  const other = path.join(w.root, "other-repository");
  w.command(["git", "init", "-q", "-b", "test", other]);
  w.git(other, "commit", "-qm", "Other", "--allow-empty");
  w.rl(["--repo", "missing", "sync"], { cwd: w.a, ok: false });
  const untouched = [w.b, unowned, deleted, w.repo, other].map((root) =>
    w.git(root, "rev-parse", "HEAD"),
  );
  commit(writer, "new-base.txt");
  w.git(writer, "push", "-q", "origin", "develop");
  const report = sync(["feature/a"]);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].branch, "feature/a");
  assert.deepEqual(
    [w.b, unowned, deleted, w.repo, other].map((root) =>
      w.git(root, "rev-parse", "HEAD"),
    ),
    untouched,
  );
  assert.match(
    w.rl(["sync", "unowned"], { cwd: w.repo, ok: false }).stderr,
    /Active RL workspace not found/,
  );
  assert.match(
    w.rl(["sync", "--unknown"], { cwd: w.repo, ok: false }).stderr,
    /Usage: rl sync/,
  );
});

test("batch sync pulls the published branch before merging its PR base and ignores saved bases without an open PR", (t) => {
  const { w, writer, commit, setPr, sync } = fixture(t);
  w.git(writer, "fetch", "origin");
  w.git(writer, "switch", "feature/a");
  const published = commit(writer, "published.txt");
  w.git(writer, "push", "origin", "feature/a");
  w.git(writer, "switch", "develop");
  const base = commit(writer, "integration.txt");
  w.git(writer, "push", "origin", "develop");
  setPr("feature/b", "");
  const before = w.git(w.b, "rev-parse", "HEAD");
  sync();
  assert.equal(w.git(w.a, "rev-parse", "HEAD^1"), published);
  assert.equal(w.git(w.a, "rev-parse", "HEAD^2"), base);
  assert.equal(w.git(w.b, "rev-parse", "HEAD"), before);
});

test("a conflicting branch pull prevents its PR base merge", (t) => {
  const { w, writer, commit, sync } = fixture(t);
  const before = commit(w.a, "same.txt", "local");
  w.git(writer, "fetch", "origin");
  w.git(writer, "switch", "feature/a");
  commit(writer, "same.txt", "published");
  w.git(writer, "push", "origin", "feature/a");
  w.git(writer, "switch", "develop");
  commit(writer, "base-only.txt");
  w.git(writer, "push", "origin", "develop");
  const result = sync(["feature/a"], false).results[0];
  assert.equal(result.status, "conflict");
  assert.equal(result.base, "origin/feature/a");
  assert.equal(w.git(w.a, "rev-parse", "HEAD"), before);
  assert.equal(w.git(w.a, "status", "--porcelain"), "");
  assert.ok(!fs.existsSync(path.join(w.a, "base-only.txt")));
});

test("an interrupted merge is aborted and remaining workspaces are left untouched", (t) => {
  const { w, writer, commit, sync } = fixture(t);
  const before = [w.a, w.b].map((root) => w.git(root, "rev-parse", "HEAD"));
  commit(writer, "new-base.txt");
  w.git(writer, "push", "-q", "origin", "develop");

  w.stub(
    "git",
    `
const cp = require('node:child_process');
const args = process.argv.slice(2);
if (args.slice(-3).join(" ") === "remote get-url origin") {console.log("git@github.com:example/project.git"); process.exit(0);}
if (args[0] === 'merge' && args.includes('--ff')) {
  const result = cp.spawnSync(process.env.SYNC_REAL_GIT, ['merge', '--no-ff', '--no-commit', args.at(-1)], {stdio:'inherit'});
  process.exit(result.status === 0 ? 130 : 1);
}
const result = cp.spawnSync(process.env.SYNC_REAL_GIT, args, {stdio:'inherit'});
process.exit(result.status ?? 1);
`,
  );
  const report = sync([], false);
  assert.equal(report.summary.failed, 1);
  assert.equal(report.summary.skipped, 1);
  assert.match(report.results[0].detail, /interrupted.*aborted/);
  assert.match(report.results[1].detail, /interrupted/);
  assert.deepEqual(
    [w.a, w.b].map((root) => w.git(root, "rev-parse", "HEAD")),
    before,
  );
  assert.equal(w.git(w.a, "status", "--porcelain"), "");
  assert.ok(
    !fs.existsSync(w.git(w.a, "rev-parse", "--git-path", "MERGE_HEAD")),
  );
});

test("a deleted remote cannot supply a stale cached base and an empty batch needs no fetch", (t) => {
  const { w, setPr, sync } = fixture(t);
  const oid = w.git(w.repo, "rev-parse", "HEAD");
  w.git(w.repo, "update-ref", "refs/remotes/removed/develop", oid);
  setPr("feature/a", "removed/develop");
  const missing = sync(["feature/a"], false);
  assert.equal(missing.summary.failed, 1);
  assert.match(missing.results[0].detail, /Branch unavailable/);
  for (const root of [w.a, w.b]) {
    const file = path.join(w.status(root).stateDirectory, "instance.json");
    const data = readJson(file);
    data.status = "deleted";
    write(file, JSON.stringify(data));
  }
  w.git(
    w.repo,
    "remote",
    "set-url",
    "origin",
    path.join(w.root, "missing.git"),
  );
  const empty = sync();
  assert.deepEqual(empty.fetches, []);
  assert.deepEqual(empty.results, []);
});

test("sync human output stays readable and help is available without repository configuration", (t) => {
  const { w, sync } = fixture(t);
  assert.equal(sync().summary["up-to-date"], 2);
  const output = w.rl(["sync"], { cwd: w.a }).stdout;
  assert.match(output, /Sync results/);
  assert.match(output, /feature\/a ← origin\/develop/);
  assert.match(output, /2 up-to-date/);
  w.env.RL_CONFIG = path.join(w.root, "missing-config");
  for (const argv of [
    ["sync", "--help"],
    ["help", "sync"],
    ["--repo", "unknown", "sync", "-h"],
  ])
    assert.match(w.rl(argv).stdout, /Usage: rl sync/);
});

test("opening a workspace refreshes its upstream and merges only the open PR base", (t) => {
  const { w, writer, commit } = fixture(t);
  w.git(w.a, "push", "-qu", "origin", "HEAD:tracked-a");
  w.git(writer, "fetch", "origin");
  w.git(writer, "switch", "-c", "tracked-a", "origin/tracked-a");
  const upstream = commit(writer, "feature.txt");
  w.git(writer, "push", "origin", "tracked-a");
  w.git(writer, "switch", "-c", "test", "develop");
  commit(writer, "integration.txt");
  w.git(writer, "push", "-u", "origin", "test");

  w.git(writer, "switch", "-c", "release", "develop");
  const releaseTip = commit(writer, "integration.txt", "release change");
  w.git(writer, "push", "-u", "origin", "release");
  w.stub(
    "gh",
    `
const args = process.argv.slice(2);
if (args.includes("head=example:feature/b")) { console.log("[]"); process.exit(0); }
if (!(args.includes("repos/example/project/pulls") && args.includes("head=example:tracked-a") && args.includes("state=open"))) process.exit(1);
const repo = {full_name:"example/project"};
console.log(JSON.stringify(process.env.SYNC_OPEN_PR ? [{state:"open",head:{repo,ref:"tracked-a"},base:{repo,ref:"release"}}] : []));
`,
  );
  w.stub(
    "fzf",
    `const rows = require("node:fs").readFileSync(0, "utf8").split("\\n"); console.log(rows.find(row => row.startsWith("workspace A\\t")));`,
  );
  assert.equal(w.rl([]).stdout.trim(), w.a);
  assert.equal(w.git(w.a, "rev-parse", "HEAD"), upstream);
  w.git(w.b, "branch", "--set-upstream-to", "origin/test");
  const opened = w.rl(["switch", "feature/b"]);
  assert.doesNotMatch(opened.stderr, /Workspace update incomplete/);
  assert.equal(
    w.git(w.b, "rev-parse", "HEAD"),
    w.git(w.repo, "rev-parse", "HEAD"),
  );
  w.env.SYNC_OPEN_PR = "1";
  assert.equal(w.rl(["switch", "feature/a"]).stdout.trim(), w.a);
  assert.equal(w.git(w.a, "rev-parse", "HEAD^1"), upstream);
  assert.equal(w.git(w.a, "rev-parse", "HEAD^2"), releaseTip);

  commit(w.a, "integration.txt", "feature edit");
  w.git(w.a, "push", "origin", "HEAD:tracked-a");
  w.git(writer, "fetch", "origin");
  w.git(writer, "switch", "tracked-a");
  w.git(writer, "merge", "--ff-only", "origin/tracked-a");
  const nextUpstream = commit(writer, "later.txt");
  w.git(writer, "push", "origin", "tracked-a");
  w.git(writer, "switch", "release");
  commit(writer, "integration.txt", "release edit");
  w.git(writer, "push", "origin", "release");

  const result = w.rl(["switch", "feature/a"]);
  assert.equal(result.stdout.trim(), w.a);
  assert.match(
    result.stderr,
    /origin\/release.*conflict.*aborted.*integration\.txt/i,
  );
  assert.equal(w.git(w.a, "rev-parse", "HEAD"), nextUpstream);
  assert.equal(w.git(w.a, "status", "--porcelain"), "");
  assert.equal(
    w.git(w.b, "rev-parse", "HEAD"),
    w.git(w.repo, "rev-parse", "HEAD"),
  );
});
