import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Workspace, readJson, read, write, sessionPicker } from "./helpers.js";

test("ephemeral workflow hooks provide context without recording sessions or changing activity", (t) => {
  const w = new Workspace(t);
  const before = w.status();
  const file = path.join(before.stateDirectory, "instance.json"),
    original = read(file);
  w.env.RL_WORKFLOW_RUN = randomUUID();
  w.env.RL_WORKFLOW_STEP = "behavior";
  for (const agent of ["codex", "claude"]) {
    assert.match(w.hook(agent, randomUUID()).stdout, /RL feature workspace/);
    w.hook(agent, randomUUID(), { event: "Stop" });
  }
  assert.equal(read(file), original);
  assert.deepEqual(w.status().sessions, before.sessions);
});

for (const agent of ["codex", "claude"]) {
  test(`${agent} lifecycle separates activity, child sessions, and resumable history`, (t) => {
    const w = new Workspace(t),
      sid = randomUUID();
    const initial = JSON.parse(w.hook(agent, sid).stdout);
    assert.equal(initial.hookSpecificOutput.hookEventName, "SessionStart");
    assert.equal(w.hook(agent, sid, { event: "UserPromptSubmit" }).stdout, "");
    assert.equal(w.status().activity[agent][0].state, "working");
    const sessions = w.status().sessions;
    w.hook(agent, sid, {
      event: "SubagentStart",
      extra: { agent_id: "child-1" },
    });
    assert.deepEqual(w.status().sessions, sessions);
    assert.equal(
      w.status().activity[agent].find((a: { childId?: string }) => a.childId)
        .state,
      "working",
    );
    assert.deepEqual(
      JSON.parse(
        w.hook(agent, sid, {
          event: "SubagentStop",
          extra: { agent_id: "child-1" },
        }).stdout,
      ),
      {},
    );
    assert.equal(
      w.status().activity[agent].find((a: { childId?: string }) => !a.childId)
        .state,
      "working",
    );
    assert.deepEqual(
      JSON.parse(
        w.hook(agent, sid, { event: "Stop", extra: { stop_hook_active: true } })
          .stdout,
      ),
      {},
    );
    assert.equal(
      w.status().activity[agent].find((a: { childId?: string }) => !a.childId)
        .state,
      "idle",
    );
    assert.equal(w.hook(agent, sid, { event: "SessionEnd" }).stdout, "");
    assert.equal(
      w.status().activity[agent].find((a: { childId?: string }) => !a.childId)
        .state,
      "ended",
    );
    assert.equal(w.status().status, "active");
    assert.deepEqual(w.status().sessions, sessions);
  });
  test(`${agent} context refreshes only when changed and startup restores it after compaction`, (t) => {
    const w = new Workspace(t),
      sid = randomUUID();
    w.hook(agent, sid);
    w.rl(["notes", "append", "progress", "-"], {
      cwd: w.a,
      input: "Next: finish the integration",
    });
    assert.match(
      w.hook(agent, sid, { event: "UserPromptSubmit" }).stdout,
      /finish the integration/,
    );
    assert.equal(w.hook(agent, sid, { event: "UserPromptSubmit" }).stdout, "");
    assert.match(
      w.hook(agent, sid, { extra: { source: "compact" } }).stdout,
      /finish the integration/,
    );
    assert.equal(w.status().activity[agent][0].state, "working");
    assert.equal(w.status().sessions[agent].length, 1);
    assert.equal(w.status().activity[agent].length, 1);
  });
}

test("doctor distinguishes installed hooks, observed events, stale activity, and historical errors without writing state", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  w.stub("codex", "console.log('codex-cli 1.2.3');");
  let report = JSON.parse(
    w.rl(["doctor", "codex", "--json"], { cwd: w.a }).stdout,
  );
  assert.equal(report.agents[0].installed, true);
  assert.equal(report.agents[0].lastSuccess, null);
  assert.equal(report.agents[0].compatibility, "unverified");
  assert.equal(report.agents[0].trust, "unknown");
  assert.equal(report.agents[0].version, "codex-cli 1.2.3");
  w.hook("codex", sid);
  const failed = w.hook("codex", "--last", { ok: false });
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /UUID/);
  const file = path.join(w.status().stateDirectory, "instance.json"),
    data = readJson(file);
  data.activity.codex[0].state = "working";
  data.activity.codex[0].observedAt = "2000-01-01T00:00:00.000Z";
  write(file, JSON.stringify(data));
  const before = read(file);
  report = JSON.parse(w.rl(["doctor", "codex", "--json"], { cwd: w.a }).stdout);
  assert.equal(report.agents[0].lastSuccess.event, "SessionStart");
  assert.match(report.agents[0].lastError.message, /UUID/);
  assert.equal(report.agents[0].activity[0].state, "stale");
  assert.equal(read(file), before);
  assert.equal(w.status().activity.codex[0].state, "stale");
  assert.equal(read(file), before);
  const config = path.join(w.a, ".codex/hooks.json"),
    hooks = readJson(config);
  delete hooks.hooks.Stop;
  write(config, JSON.stringify(hooks));
  report = JSON.parse(
    w.rl(["doctor", "codex", "--json"], { cwd: w.a, ok: false }).stdout,
  );
  assert.deepEqual(report.agents[0].missingEvents, ["Stop"]);
  w.rl(["setup", "adopt"], { cwd: w.a });
  assert.equal(
    JSON.parse(w.rl(["doctor", "codex", "--json"], { cwd: w.a }).stdout)
      .agents[0].installed,
    true,
  );
  write(config, "{bad");
  assert.match(
    JSON.parse(
      w.rl(["doctor", "codex", "--json"], { cwd: w.a, ok: false }).stdout,
    ).agents[0].configError,
    /Cannot read/,
  );
});

test("observed Codex thread IDs are separate from verified CLI resume identifiers", (t) => {
  const w = new Workspace(t);
  w.hook("codex", "thr_example");
  assert.equal(w.status().activity.codex[0].resumable, false);
  assert.deepEqual(w.status().sessions.codex, []);
  w.rl(["resume", "codex"], { cwd: w.a, ok: false });
  assert.ok(!fs.existsSync(w.log));
  w.hook("codex", "thr_example", { cwd: w.b, ok: false });
  assert.deepEqual(w.status(w.b).activity.codex, []);
});

test("copied hook events and changed branches cannot write diagnostics to another instance", (t) => {
  const w = new Workspace(t),
    a = path.join(w.status().stateDirectory, "instance.json"),
    b = path.join(w.status(w.b).stateDirectory, "instance.json");
  const before = [read(a), read(b)];
  w.hook("codex", randomUUID(), {
    cwd: w.b,
    hookRoot: w.a,
    event: "Stop",
    ok: false,
  });
  assert.deepEqual([read(a), read(b)], before);
  w.git(w.a, "checkout", "-q", "-b", "changed");
  w.hook("codex", randomUUID(), { event: "SessionEnd" });
  assert.equal(read(a), before[0]);
});

test("late Stop events do not change which session resumes, and missing CLIs are reported", (t) => {
  const w = new Workspace(t),
    first = randomUUID(),
    latest = randomUUID();
  w.hook("claude", first);
  w.hook("claude", latest);
  w.hook("claude", first, { event: "Stop" });
  sessionPicker(w);
  w.rl(["resume", "claude"], { cwd: w.a });
  assert.deepEqual(w.calls().at(-1).argv.slice(1), ["--resume", latest]);
  w.stub("claude", "process.exit(42);");
  const report = JSON.parse(
    w.rl(["doctor", "claude", "--json"], { cwd: w.a, ok: false }).stdout,
  );
  assert.equal(report.agents[0].cliAvailable, false);
  assert.match(report.agents[0].cliError, /failed/);
});

test("edits beyond the context excerpt still refresh the next prompt", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  w.rl(["notes", "set", "context", "-"], {
    cwd: w.a,
    input: "x".repeat(13000),
  });
  w.hook("codex", sid);
  assert.equal(w.hook("codex", sid, { event: "UserPromptSubmit" }).stdout, "");
  w.rl(["notes", "append", "context", "-"], {
    cwd: w.a,
    input: "New decision beyond excerpt",
  });
  assert.match(
    w.hook("codex", sid, { event: "UserPromptSubmit" }).stdout,
    /Excerpt truncated/,
  );
});

test("manual session registration respects ownership established by stop-only observations", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  w.hook("claude", sid, { event: "Stop" });
  assert.deepEqual(w.status().sessions.claude, []);
  w.rl(["agent", "save", "claude", sid], { cwd: w.b, ok: false });
  assert.deepEqual(w.status(w.b).sessions.claude, []);
});

test("extended hooks are opt-in and preserve notification activity and session ownership", (t) => {
  const w = new Workspace(t);
  const sid = randomUUID();
  assert.equal(
    readJson(path.join(w.a, ".codex/hooks.json")).hooks.Interrupt,
    undefined,
  );
  w.rl(["setup", "adopt", "--extended-hooks"], { cwd: w.a });
  assert.equal(
    readJson(path.join(w.a, ".codex/hooks.json")).hooks.Interrupt[0].hooks[0]
      .timeout,
    3,
  );
  for (const agent of ["codex", "claude"]) {
    w.hook(agent, sid);
    w.hook(agent, sid, { event: "UserPromptSubmit" });
    if (agent === "claude") {
      assert.equal(w.hook(agent, sid, { event: "Notification" }).stdout, "");
      assert.equal(w.status().activity.claude[0].state, "working");
    }
    assert.equal(
      w.hook(agent, sid, {
        event: agent === "codex" ? "Interrupt" : "StopFailure",
      }).stdout,
      "",
    );
    assert.equal(w.status().activity[agent][0].state, "idle");
    assert.equal(w.status().sessions[agent].length, 1);
  }
  w.rl(["doctor", "--repair", "--json"], { cwd: w.a });
  assert.ok(
    readJson(path.join(w.a, ".claude/settings.local.json")).hooks.StopFailure,
  );
});

test("started and resumed agents execute installed hooks with the launching RL build", (t) => {
  const w = new Workspace(t);
  const sid = randomUUID();
  w.stub("rl", 'console.error("stale RL hook executable"); process.exit(1);');
  w.env.TEST_HOOK_COMMAND = w.hookCommand("claude");
  w.env.TEST_HOOK_INPUT = JSON.stringify({
    cwd: w.a,
    hook_event_name: "SessionStart",
    session_id: sid,
    source: "startup",
  });
  w.stub(
    "claude",
    `
    const {spawnSync} = require("node:child_process");
    const result = spawnSync("/bin/sh", ["-c", process.env.TEST_HOOK_COMMAND], {
      encoding: "utf8", input: process.env.TEST_HOOK_INPUT
    });
    if (result.status !== 0) throw new Error(result.stderr);
    if (JSON.parse(result.stdout).hookSpecificOutput.hookEventName !== "SessionStart") process.exit(1);
  `,
  );
  w.rl(["agent", "start", "claude"], { cwd: w.a });
  const started = w.status().activity.claude[0];
  assert.equal(started.sessionId, sid);
  w.rl(["resume", "claude"], { cwd: w.a });
  const resumed = w.status().activity.claude[0];
  assert.equal(resumed.sessionId, sid);
  assert.ok(started.attemptId && resumed.attemptId);
  assert.notEqual(resumed.attemptId, started.attemptId);
});

test("detached HEAD permits tools without updating branch metadata and hooks resume after reattachment", (t) => {
  const w = new Workspace(t);
  const file = path.join(w.status().stateDirectory, "instance.json");
  const before = read(file);
  const sid = randomUUID();
  w.git(w.a, "switch", "--detach");
  for (const agent of ["claude", "codex"]) {
    const result = w.hook(agent, sid, {
      event: "PreToolUse",
      extra: { tool_name: "Bash", tool_input: { command: "git status" } },
    });
    assert.doesNotMatch(result.stdout, /deny|block/i);
  }
  assert.equal(read(file), before);
  w.git(w.a, "switch", "feature/a");
  assert.match(w.hook("codex", sid).stdout, /RL feature workspace/);
});

test("Codex workspace-write hooks deliver all lifecycle responses with read-only RL state", (t) => {
  if (process.getuid?.() === 0)
    return t.skip("root bypasses directory write permissions");
  const w = new Workspace(t);
  const sid = randomUUID();
  const stateDirectory = w.status().stateDirectory;
  const file = path.join(stateDirectory, "instance.json");
  const before = read(file);
  const lockDirectory = path.dirname(stateDirectory);
  fs.chmodSync(lockDirectory, 0o555);
  try {
    const eventFile = path.join(w.root, "plan.json");
    write(eventFile, JSON.stringify({ event: "task_planned" }));
    const call = w.rl(
      [
        "workflow",
        "event",
        "--agent",
        "codex",
        "--session",
        sid,
        "--file",
        eventFile,
      ],
      { cwd: w.a },
    );
    assert.deepEqual(JSON.parse(call.stdout), []);
    const beforeEdit = w.hook("codex", sid, {
      event: "PreToolUse",
      extra: { tool_name: "apply_patch" },
    });
    assert.doesNotMatch(beforeEdit.stdout, /deny|block/i);
    for (const event of [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "SubagentStart",
      "SubagentStop",
      "Stop",
      "SessionEnd",
    ]) {
      const output = w.hook("codex", sid, {
        event,
        extra: event.startsWith("Subagent") ? { agent_id: "child-1" } : {},
      }).stdout;
      if (event === "SessionStart")
        assert.match(output, /RL feature workspace/);
      if (event === "Stop") assert.deepEqual(JSON.parse(output), {});
    }
    assert.equal(read(file), before);
    assert.equal(w.git(w.a, "status", "--porcelain"), "");
    const report = JSON.parse(
      w.rl(["doctor", "codex", "--json"], { cwd: w.a, ok: false }).stdout,
    );
    assert.equal(report.agents[0].lastSuccess.event, "SessionEnd");
    assert.equal(report.agents[0].deliverySource, "workspace");
    const copied = w.hook("codex", sid, { cwd: w.b, hookRoot: w.a, ok: false });
    assert.match(copied.stderr, /different RL instance/);
    assert.equal(fs.existsSync(path.join(w.b, ".rl-hook-status")), false);
  } finally {
    fs.chmodSync(lockDirectory, 0o700);
  }
  w.hook("codex", sid);
  const restored = JSON.parse(
    w.rl(["doctor", "codex", "--json"], { cwd: w.a }).stdout,
  );
  assert.equal(restored.agents[0].lastSuccess.event, "SessionStart");
  assert.equal(restored.agents[0].deliverySource, undefined);

  w.rl(["workflow", "init"], { cwd: w.a });
  const configFile = path.join(w.a, ".rl/agent-workflows.json");
  const config = readJson(configFile);
  config.workflows[config.default].triggers = [{ event: "before_edit" }];
  write(configFile, JSON.stringify(config));
  fs.chmodSync(lockDirectory, 0o555);
  try {
    const gate = JSON.parse(
      w.hook("codex", sid, {
        event: "PreToolUse",
        extra: { tool_name: "Edit", tool_input: { file_path: "app.ts" } },
      }).stdout,
    ).hookSpecificOutput;
    assert.equal(gate.permissionDecision, "deny");
    assert.match(
      gate.permissionDecisionReason,
      /read-only access to shared state/,
    );
  } finally {
    fs.chmodSync(lockDirectory, 0o700);
  }
});

test("Codex delivers a trusted main-checkout hook to the adopted worktree in its payload", (t) => {
  const w = new Workspace(t);
  w.rl(["setup", "adopt"], { cwd: w.repo });
  const source = path.join(w.status(w.repo).stateDirectory, "instance.json");
  const before = read(source);
  const sid = randomUUID();
  const hook = (event: string, ok = true) =>
    w.hook("codex", sid, { event, cwd: w.a, hookRoot: w.repo, ok });
  assert.match(hook("SessionStart").stdout, /feature\/a/);
  hook("PreToolUse");
  hook("PostToolUse");
  assert.deepEqual(JSON.parse(hook("Stop").stdout), {});
  assert.equal(w.status(w.a).sessions.codex[0].id, sid);
  assert.equal(read(source), before);

  fs.copyFileSync(
    path.join(w.repo, ".codex/hooks.json"),
    path.join(w.a, ".codex/hooks.json"),
  );
  assert.match(hook("Stop", false).stderr, /different RL instance/);
  assert.equal(read(source), before);
});

test("session journals keep full prompts and bounded replies across resumed turns", (t) => {
  const w = new Workspace(t);
  const sid = randomUUID();
  w.env.RL_OBSIDIAN_VAULT = path.join(w.root, "My Vault");
  const prompt =
    "Check the following patch.\n" +
    "`".repeat(5) +
    "\n" +
    "long input ".repeat(201);
  for (const agent of ["codex", "claude"]) {
    for (const turn of ["one", "two"]) {
      w.hook(agent, sid, {
        event: "UserPromptSubmit",
        extra: { prompt, turn_id: turn },
      });
      const extra = {
        turn_id: turn,
        last_assistant_message:
          turn === "one"
            ? "Fixed the parser.\n" +
              "\nExample sentence.".repeat(180) +
              "\nAll 12 tests passed."
            : "Done.",
      };
      w.hook(agent, sid, { event: "Stop", extra });
      w.hook(agent, sid, { event: "Stop", extra });
    }
    const folder = w.rl(["notes", "sessions"], { cwd: w.a }).stdout.trim();
    assert.ok(folder.startsWith(w.env.RL_OBSIDIAN_VAULT + path.sep));
    const note = read(path.join(folder, agent + "-" + sid + ".md"));
    assert.equal(note.split(prompt).length, 3);
    assert.equal(note.split("Done.").length, 2);
    assert.match(note, /All 12 tests passed/);
    assert.ok(note.length < 2 * prompt.length + 2000);
  }
});

test("journals queue prompts and replies under a read-only shared state lock and deliver both on resume", (t) => {
  if (process.getuid?.() === 0)
    return t.skip("root bypasses directory permissions");
  const w = new Workspace(t),
    sid = randomUUID();
  const root = path.dirname(w.status().stateDirectory);
  fs.chmodSync(root, 0o555);
  try {
    w.hook("codex", sid, {
      event: "UserPromptSubmit",
      extra: { prompt: "Queued prompt", turn_id: "one" },
    });
    w.hook("codex", sid, {
      event: "Stop",
      extra: { last_assistant_message: "Queued answer", turn_id: "one" },
    });
    assert.equal(w.git(w.a, "status", "--porcelain"), "");
  } finally {
    fs.chmodSync(root, 0o700);
  }
  w.hook("codex", sid);
  const file = path.join(
    w.rl(["notes", "sessions"], { cwd: w.a }).stdout.trim(),
    "codex-" + sid + ".md",
  );
  const text = read(file);
  assert.ok(
    text.indexOf("Queued prompt") >= 0 &&
      text.indexOf("Queued prompt") < text.indexOf("Queued answer"),
  );
  w.hook("codex", sid);
  assert.equal(read(file), text);
});

test("Codex tool gates pass routine RL calls and quoted note input", (t) => {
  const w = new Workspace(t);
  w.rl(["workflow", "init"], { cwd: w.a });
  const configFile = path.join(w.a, ".rl/agent-workflows.json");
  const config = readJson(configFile);
  config.workflows[config.default].triggers = [{ event: "before_tool" }];
  write(configFile, JSON.stringify(config));
  const sid = randomUUID();
  const gate = (cmd: string) =>
    w.hook("codex", sid, {
      event: "PreToolUse",
      extra: { tool_name: "exec_command", tool_input: { cmd } },
    }).stdout;
  for (const cmd of [
    "rl notes sessions",
    "rl workflow pending --json",
    "rl notes append progress - <<'EOF'\nliteral $HOME && other\nEOF",
  ])
    assert.doesNotMatch(
      gate(cmd),
      /permissionDecision":"?\s*"deny"|permissionDecisionReason/,
    );
  for (const cmd of [
    "rl exec echo test",
    "rl workflow pending && whoami",
    "rl notes append progress - <<'EOF'\nnote\nEOF\nwhoami\nEOF",
  ])
    assert.match(gate(cmd), /permissionDecisionReason/);
});
