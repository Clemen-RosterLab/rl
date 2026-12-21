import { dashboardGroups } from "../dist/dashboard/snapshot.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CLI, ROOT, Workspace, write } from "./helpers.js";
import {
  countsAsLogic,
  draftWorkspace,
  workloadLines,
} from "../dist/orchestration/sniper-diff.js";

const patch = (file: string, value: string) =>
  `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${value}\n`;

test("sniperflow enforces exact writer paths and budgets additions from the initial dirty tree", (t) => {
  const w = new Workspace(t);
  write(path.join(w.a, "existing.ts"), "existing\n");
  const directory = fs.mkdtempSync(path.join(w.root, "draft-"));
  const draft = draftWorkspace(w.a, directory);
  assert.throws(
    () => draft.applyWriter(patch("wrong.ts", "bad"), ["allowed.ts"]),
    /unassigned/,
  );
  assert.equal(draft.tree(), draft.base);
  draft.applyWriter(patch("allowed.ts", "good"), ["allowed.ts"]);
  draft.applyWriter(patch("allowed.test.ts", "test"), ["allowed.test.ts"]);
  assert.equal(workloadLines(draft.cwd, draft.base, draft.tree()), 1);
  for (const name of ["test/example.py", "src/app.test.ts", "x.css", "y.json"])
    assert.equal(countsAsLogic(name), false);
  write(path.join(w.a, "existing.ts"), "external edit\n");
  assert.throws(() => draft.deliver(), /checkout changed/);
  assert.ok(!fs.existsSync(path.join(w.a, "allowed.ts")));
});

test("isolates unstaged writer edits, checks reported patches, and enforces ownership before merging", (t) => {
  const w = new Workspace(t);
  write(path.join(w.a, "schema.graphql"), "old\n");
  const draft = draftWorkspace(
    w.a,
    fs.mkdtempSync(path.join(w.root, "draft-")),
  );
  const writer = draft.writerCheckout(1);
  const peer = draft.writerCheckout(2);
  write(path.join(writer.cwd, "schema.graphql"), "changed\n");
  write(path.join(writer.cwd, "new.ts"), "hello\n");
  w.git(writer.cwd, "add", "-N", "--", "new.ts");
  assert.equal(
    fs.readFileSync(path.join(peer.cwd, "schema.graphql"), "utf8"),
    "old\n",
  );
  assert.throws(() => writer.patch(patch("new.ts", "hello")), /differs/);
  const delta = writer.patch("");
  assert.throws(() => draft.applyWriter(delta, ["new.ts"]), /unassigned/);
  assert.equal(draft.tree(), draft.base);
  const reported = w.git(writer.cwd, "diff", "--cached", "HEAD") + "\n";
  draft.applyWriter(writer.patch(reported), ["schema.graphql", "new.ts"]);
  assert.equal(
    fs.readFileSync(path.join(draft.cwd, "schema.graphql"), "utf8"),
    "changed\n",
  );
  assert.equal(
    fs.readFileSync(path.join(w.a, "schema.graphql"), "utf8"),
    "old\n",
  );
});

test("legacy resume imports direct and intent-to-add edits without modifying the old draft or source", (t) => {
  const w = new Workspace(t);
  write(path.join(w.a, "tracked.ts"), "before\n");
  const directory = fs.mkdtempSync(path.join(w.root, "draft-"));
  const original = draftWorkspace(w.a, directory);
  fs.unlinkSync(path.join(directory, "baseline.json"));
  write(path.join(original.cwd, "tracked.ts"), "after\n");
  write(path.join(original.cwd, "new.ts"), "new\n");
  w.git(original.cwd, "add", "-N", "--", "new.ts");
  const oldStatus = w.git(original.cwd, "status", "--porcelain");
  assert.throws(() => draftWorkspace(w.a, directory, true), /--baseline/);
  const resumed = draftWorkspace(w.a, directory, true, original.base);
  assert.notEqual(resumed.cwd, original.cwd);
  assert.equal(
    fs.readFileSync(path.join(resumed.cwd, "new.ts"), "utf8"),
    "new\n",
  );
  assert.equal(w.git(original.cwd, "status", "--porcelain"), oldStatus);
  assert.equal(
    fs.readFileSync(path.join(w.a, "tracked.ts"), "utf8"),
    "before\n",
  );
  resumed.deliver();
  assert.equal(
    fs.readFileSync(path.join(w.a, "tracked.ts"), "utf8"),
    "after\n",
  );
  assert.equal(fs.readFileSync(path.join(w.a, "new.ts"), "utf8"), "new\n");
});

test("budget measures net growth across eligible files and both sides of renames", (t) => {
  const w = new Workspace(t);
  write(path.join(w.a, "old.ts"), "old\nsecond\n");
  write(path.join(w.a, "fixture.test.ts"), "one\ntwo\nthree\n");
  const draft = draftWorkspace(
    w.a,
    fs.mkdtempSync(path.join(w.root, "draft-")),
  );
  const net = () => {
    w.git(draft.cwd, "add", "-A");
    return workloadLines(draft.cwd, draft.base, draft.tree());
  };
  write(path.join(draft.cwd, "old.ts"), "replacement\nsecond\n");
  assert.equal(net(), 0);
  fs.unlinkSync(path.join(draft.cwd, "old.ts"));
  write(path.join(draft.cwd, "new.ts"), "new\n");
  assert.equal(net(), -1);
  fs.renameSync(
    path.join(draft.cwd, "fixture.test.ts"),
    path.join(draft.cwd, "imported.ts"),
  );
  assert.equal(net(), 2);
});

test("deleting tests gives no credit against the production line budget", (t) => {
  const w = new Workspace(t);
  write(path.join(w.a, "obsolete.test.ts"), "// test line\n".repeat(200));
  const draft = draftWorkspace(
    w.a,
    fs.mkdtempSync(path.join(w.root, "draft-")),
  );
  fs.unlinkSync(path.join(draft.cwd, "obsolete.test.ts"));
  write(path.join(draft.cwd, "feature.ts"), "work();\n".repeat(501));
  w.git(draft.cwd, "add", "-A");
  assert.equal(workloadLines(draft.cwd, draft.base, draft.tree()), 501);
});

function provider(w: Workspace, name = "codex") {
  w.env.SNIPER_LOG = path.join(w.root, "sniper.jsonl");
  w.stub(
    name,
    fs.readFileSync(
      path.join(ROOT, "tests/fixtures/sniperflow-provider.cjs"),
      "utf8",
    ),
  );
}
test("public sniperflow launches roles, grants a requested extension, serializes overlapping writers and delivers after review", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_REJECT = path.join(w.root, "first-rejection");
  const args = ["workflow", "sniperflow"];
  const started = Date.now();
  const result = w.rl([...args, "Implement the feature", "--lines", "1"], {
    cwd: w.a,
  });
  assert.match(result.stdout, /accepted · 1\/1/);
  assert.equal(
    fs.readFileSync(path.join(w.a, "feature.ts"), "utf8"),
    "hello\n",
  );
  const events = fs
    .readFileSync(w.env.SNIPER_LOG!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(events.find((e) => e.role === "writer-1").seconds, 900);
  assert.equal(events.find((e) => e.role === "quality").seconds, 600);
  const roles = events.map((e) => e.role);
  for (const role of [
    "orchestrator",
    "specialist",
    "product-owner",
    "regression",
    "quality",
    "minimality",
    "writer-1",
    "writer-2",
  ])
    assert.ok(roles.includes(role), role);
  assert.equal(roles.filter((r) => r === "quality").length, 2);
  const state = JSON.parse(w.rl([...args, "--status"], { cwd: w.a }).stdout);
  assert.equal(state.status, "accepted");
  const observed = dashboardGroups(w.state, Date.now()).groups.find(
    (g) => g.id === state.id,
  )!;
  assert.equal(observed.outcome, "accepted");
  assert.ok(
    observed.agents.some(
      (a) =>
        a.role === "quality" && a.phase === "review" && a.review === "approved",
    ),
  );
  assert.ok(
    observed.agents.some(
      (a) => a.role === "writer-1" && a.state === "finished",
    ),
  );
  assert.equal(
    new Set(observed.agents.map((a) => a.attemptId)).size,
    observed.agents.length,
  );
  const launchTime = Date.parse(state.deadline) - 3 * 60 * 60 * 1000;
  assert.ok(launchTime >= started && launchTime <= Date.now());
});

test("a queued writer can start once its file is free while an unrelated writer is still running", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_WRITER_GATE = path.join(w.root, "verified");
  const run = w.rl(["workflow", "sniperflow", "Implement", "--seconds", "20"], {
    cwd: w.a,
  });
  assert.match(run.stdout, /Sniperflow accepted/);
  assert.equal(fs.readFileSync(w.env.SNIPER_WRITER_GATE, "utf8"), "verified");
});

test("failed run resumes the missing review with the same ID and already merged writers", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_FAIL_REVIEW = path.join(w.root, "interrupted");
  const args = ["workflow", "sniperflow"];
  const first = w.rl([...args, "Implement"], { cwd: w.a, ok: false });
  assert.match(first.stderr, /Resume this run/);
  const state = () =>
    JSON.parse(w.rl([...args, "--status"], { cwd: w.a }).stdout);
  const failed = state();
  assert.equal(failed.status, "failed");
  assert.ok(!fs.existsSync(path.join(w.a, "feature.ts")));
  delete w.env.SNIPER_FAIL_REVIEW;
  write(path.join(w.a, "outside.ts"), "external change\n");
  assert.match(
    w.rl([...args, "--resume", failed.id], { cwd: w.a, ok: false }).stderr,
    /Source checkout changed/,
  );
  fs.unlinkSync(path.join(w.a, "outside.ts"));
  const mark = fs.readFileSync(w.env.SNIPER_LOG!, "utf8").length;
  const resumed = w.rl([...args, "--resume", "--seconds", "60"], { cwd: w.a });
  assert.match(resumed.stdout, /Sniperflow accepted/);
  const events = fs
    .readFileSync(w.env.SNIPER_LOG!, "utf8")
    .slice(mark)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    events.map((e) => e.role),
    ["quality", "orchestrator"],
  );
  assert.equal(state().id, failed.id);
  assert.equal(
    fs.readFileSync(path.join(w.a, "feature.ts"), "utf8"),
    "hello\n",
  );
  assert.match(
    w.rl([...args, "--resume", failed.id], { cwd: w.a, ok: false }).stderr,
    /No unfinished/,
  );
});

test("resume finishes a partially merged writer wave without replaying its successful patch", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_FAIL_VERIFY = path.join(w.root, "failed-verify");
  const args = ["workflow", "sniperflow"];
  assert.match(
    w.rl([...args, "Implement"], { cwd: w.a, ok: false }).stderr,
    /Resume this run/,
  );
  const state = JSON.parse(w.rl([...args, "--status"], { cwd: w.a }).stdout);
  const mark = fs.readFileSync(w.env.SNIPER_LOG!, "utf8").length;
  delete w.env.SNIPER_FAIL_VERIFY;
  assert.match(
    w.rl([...args, "--resume", state.id], { cwd: w.a }).stdout,
    /Sniperflow accepted/,
  );
  const writers = fs
    .readFileSync(w.env.SNIPER_LOG!, "utf8")
    .slice(mark)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.role?.startsWith("writer"));
  assert.ok(writers.some((e) => e.task.includes('"instructions":"Verify"')));
  assert.ok(
    writers.every((e) => !e.task.includes('"instructions":"Implement"')),
  );
});

test("consultation during planning recovers from a specialist self-request and reaches delivery", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_CONSULT = "1";
  const run = w.rl(["workflow", "sniperflow", "Implement", "--seconds", "60"], {
    cwd: w.a,
  });
  assert.match(run.stdout, /Sniperflow accepted/);
  assert.match(run.stderr, /specialist: Assigned/);
  assert.equal(
    fs.readFileSync(path.join(w.a, "feature.ts"), "utf8"),
    "hello\n",
  );
});

for (const harness of ["agy", "claude", "opencode"]) {
  test(`sniperflow launched inside ${harness} uses that provider for all roles`, (t) => {
    const w = new Workspace(t);
    provider(w, harness);
    w.env.SNIPER_CLI = CLI;
    w.rl(["agent", "run", harness, "--prompt", "launch-sniperflow"], {
      cwd: w.a,
    });
    const state = JSON.parse(
      w.rl(["workflow", "sniperflow", "--status"], { cwd: w.a }).stdout,
    );
    assert.equal(state.provider, harness);
    assert.equal(state.status, "accepted");
    assert.equal(
      fs.readFileSync(path.join(w.a, "feature.ts"), "utf8"),
      "hello\n",
    );
  });
}

test("over-budget approval requires revision and fresh reviews before delivery", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_TRIM = "1";
  const result = w.rl(
    [
      "workflow",
      "sniperflow",
      "Implement",
      "--lines",
      "0",
      "--seconds",
      "60",
      "--agent-seconds",
      "45",
      "--writer-seconds",
      "75",
    ],
    { cwd: w.a },
  );
  assert.match(result.stderr, /writer-2: Assigned 75 seconds/);
  assert.match(result.stderr, /quality: Assigned 45 seconds/);
  assert.match(result.stderr, /Acceptance blocked/);
  assert.match(result.stdout, /accepted · 0\/0/);
  assert.ok(!fs.existsSync(path.join(w.a, "feature.ts")));
  assert.ok(fs.existsSync(path.join(w.a, "example.css")));
});

test("live extension updates the overall deadline and overdue agents are warned and terminated", async (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_HANG = "specialist";
  const args = ["workflow", "sniperflow"];
  const done = assert.rejects(
    w.commandAsync(
      [CLI, ...args, "Implement", "--seconds", "5", "--agent-seconds", "180"],
      { cwd: w.a },
    ),
    /overall deadline/,
  );
  const until = Date.now() + 10000;
  while (!fs.existsSync(w.env.SNIPER_LOG!) && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 30));
  const state = () =>
    JSON.parse(w.rl([...args, "--status"], { cwd: w.a }).stdout);
  const before = state();
  const after = JSON.parse(
    w.rl([...args, "--extend", "2"], { cwd: w.a }).stdout,
  );
  assert.equal(Date.parse(after.deadline) - Date.parse(before.deadline), 2000);
  await done;
  assert.equal(state().status, "stopped");
  const log = fs
    .readFileSync(w.env.SNIPER_LOG!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const warning = log.find((entry) => entry.steer);
  assert.equal(warning?.role, "specialist");
  assert.ok(
    log.some((entry) => entry.role === "specialist" && entry.seconds === 2),
  );
  assert.ok(
    log.some((entry) => entry.role === "specialist" && entry.seconds === 5),
  );
  assert.throws(() => process.kill(warning.pid, 0), /ESRCH/);
});

test("orchestrator outlives the delegated-agent deadline without a warning or restart", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_HANG = "orchestrator";
  const result = w.rl(
    [
      "workflow",
      "sniperflow",
      "Implement",
      "--seconds",
      "5",
      "--agent-seconds",
      "1",
    ],
    { cwd: w.a, ok: false },
  );
  assert.match(result.stderr, /overall deadline/);
  const events = fs
    .readFileSync(w.env.SNIPER_LOG!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(events.length, 1);
  assert.equal(events[0].role, "orchestrator");
  assert.equal(events[0].seconds, null);
});

test("a live budget decrease wins over an in-flight acceptance decision", async (t) => {
  const w = new Workspace(t);
  provider(w);
  const gate = path.join(w.root, "accept");
  w.env.SNIPER_ACCEPT_GATE = gate;
  w.env.SNIPER_TRIM = "1";
  const args = ["workflow", "sniperflow"];
  const run = w.commandAsync(
    [CLI, ...args, "Implement", "--lines", "1", "--seconds", "60"],
    { cwd: w.a },
  );
  try {
    const until = Date.now() + 30000;
    while (!fs.existsSync(gate + ".ready") && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(fs.existsSync(gate + ".ready"));
    for (const n of [10, 0])
      assert.equal(
        JSON.parse(w.rl([...args, "--lines", String(n)], { cwd: w.a }).stdout)
          .limit,
        n,
      );
  } finally {
    write(gate, "continue");
  }
  assert.match(await run, /accepted · 0\/0/);
  assert.ok(!fs.existsSync(path.join(w.a, "feature.ts")));
  assert.match(
    w.rl([...args, "--lines", "5"], { cwd: w.a, ok: false }).stderr,
    /No live sniperflow/,
  );
});

test("a writer timeout returns the unfinished assignment to the orchestrator before review", (t) => {
  const w = new Workspace(t);
  provider(w);
  w.env.SNIPER_WRITER_TIMEOUT = path.join(w.root, "stalled");
  const result = w.rl(
    ["workflow", "sniperflow", "Implement", "--seconds", "60"],
    { cwd: w.a },
  );
  assert.match(result.stdout, /accepted/);
  assert.match(result.stderr, /writer assignment did not finish/);
  const events = fs
    .readFileSync(w.env.SNIPER_LOG!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const first = events.findIndex(
    (e) => e.role === "writer-1" && e.seconds === 2,
  );
  const retry = events.findIndex(
    (e) => e.role === "writer-1" && e.seconds === 15,
  );
  assert.ok(first >= 0 && retry > first);
  assert.ok(events.findIndex((e) => e.role === "quality") > retry);
});
