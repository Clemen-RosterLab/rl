import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Workspace, read, readJson, write, sessionPicker } from "./helpers.js";

for (const agent of ["codex", "claude"]) {
  test(`bare resume automatically launches the only ${agent} session in the current workspace`, (t) => {
    const w = new Workspace(t),
      id = randomUUID();
    w.rl(["agent", "save", agent, id], { cwd: w.a });
    w.rl(
      ["agent", "save", agent === "codex" ? "claude" : "codex", randomUUID()],
      { cwd: w.b },
    );
    const capture = sessionPicker(w);
    w.env.RESUME_PICKER_EXIT = "99";
    const nested = path.join(w.a, "nested");
    fs.mkdirSync(nested);
    w.rl(["resume"], { cwd: nested });
    assert.deepEqual(
      w.calls()[0].argv.slice(1),
      agent === "codex" ? ["resume", id] : ["--resume", id],
    );
    assert.equal(w.calls()[0].cwd, w.a);
    assert.ok(!fs.existsSync(capture));
  });
}

test("bare resume offers both agents and can select an older session with the same UUID", (t) => {
  const w = new Workspace(t),
    id = randomUUID();
  w.rl(["agent", "save", "claude", id], { cwd: w.a });
  w.rl(["agent", "save", "codex", id], { cwd: w.a });
  const neighbor = randomUUID();
  w.rl(["agent", "save", "claude", neighbor], { cwd: w.b });
  const capture = sessionPicker(w);
  w.env.RESUME_PICKER_AGENT = "claude";
  w.env.RESUME_PICKER_ID = id;
  w.rl(["resume"], { cwd: w.a });
  const shown = readJson(capture);
  assert.match(shown.input, new RegExp(`codex:${id}`));
  assert.match(shown.input, new RegExp(`claude:${id}`));
  assert.match(shown.input, /Last used:.*Started:/);
  assert.doesNotMatch(shown.input, new RegExp(neighbor));
  assert.ok(!shown.args.includes("--multi"));
  assert.ok(shown.args.includes("--no-multi"));
  assert.equal(shown.cwd, w.a);
  assert.deepEqual(w.calls()[0].argv.slice(1), ["--resume", id]);
});

test("an explicit agent filters the picker and supports selecting an older session", (t) => {
  const w = new Workspace(t),
    older = randomUUID(),
    newer = randomUUID(),
    claude = randomUUID();
  for (const id of [older, newer])
    w.rl(["agent", "save", "codex", id], { cwd: w.a });
  w.rl(["agent", "save", "claude", claude], { cwd: w.a });
  const capture = sessionPicker(w);
  w.env.RESUME_PICKER_ID = older;
  w.rl(["resume", "codex"], { cwd: w.a });
  assert.doesNotMatch(readJson(capture).input, /claude/);
  assert.deepEqual(w.calls()[0].argv.slice(1), ["resume", older]);
  fs.unlinkSync(capture);
  w.env.RESUME_PICKER_EXIT = "99";
  w.rl(["resume", "claude"], { cwd: w.a });
  assert.ok(!fs.existsSync(capture));
  assert.deepEqual(w.calls()[1].argv.slice(1), ["--resume", claude]);
});

for (const [agent, flag] of [
  ["codex", "resume"],
  ["claude", "--resume"],
  ["agy", "--conversation"],
  ["opencode", "--session"],
]) {
  test(`resume ${agent} --session selects only a saved workspace session without a picker`, (t) => {
    const w = new Workspace(t);
    const older =
      agent === "opencode" ? "ses_MainSessionAbCd1234" : randomUUID();
    const neighbor = randomUUID();
    for (const id of [older, randomUUID()])
      w.rl(["agent", "save", agent, id], { cwd: w.a });
    w.rl(["agent", "save", agent, neighbor], { cwd: w.b });
    const capture = sessionPicker(w);
    assert.match(
      w.rl(["resume", agent, "--session", neighbor], { cwd: w.a, ok: false })
        .stderr,
      /recorded for workspace/,
    );
    w.rl(
      [
        "resume",
        agent,
        "--session",
        agent === "opencode" ? older : older.toUpperCase(),
      ],
      { cwd: w.a },
    );
    assert.deepEqual(
      w.calls().map((call) => call.argv.slice(1)),
      [[flag, older]],
    );
    assert.ok(!fs.existsSync(capture));
  });
}

test("resume --session requires an agent and rejects all latest flags", (t) => {
  const w = new Workspace(t);
  const id = randomUUID();
  const options = { cwd: w.a, ok: false };
  assert.match(
    w.rl(["resume", "--session", id], options).stderr,
    /requires an explicit agent/,
  );
  for (const flag of ["--latest", "-l", "--l"])
    assert.match(
      w.rl(["resume", "claude", "--session", id, flag], options).stderr,
      /Cannot combine --latest with --session/,
    );
});

test("latest flags skip the picker and resume the most recently used matching session", (t) => {
  const w = new Workspace(t),
    older = randomUUID(),
    newest = randomUUID(),
    codex = randomUUID();
  w.rl(["agent", "save", "claude", older], { cwd: w.a });
  w.rl(["agent", "save", "claude", newest], { cwd: w.a });
  w.rl(["agent", "save", "codex", codex], { cwd: w.a });
  const file = path.join(w.status().stateDirectory, "instance.json");
  const data = readJson(file);
  // Recency follows use, even when the conversation itself was created earlier.
  Object.assign(data.sessions.claude[0], {
    createdAt: "2026-01-01T00:00:00Z",
    lastUsedAt: "2026-01-02T00:00:00Z",
  });
  Object.assign(data.sessions.claude[1], {
    createdAt: "2025-12-01T00:00:00Z",
    lastUsedAt: "2026-01-04T00:00:00Z",
  });
  Object.assign(data.sessions.codex[0], {
    createdAt: "2026-01-03T00:00:00Z",
    lastUsedAt: "2026-01-03T00:00:00Z",
  });
  data.sessions.codex.push({
    id: randomUUID(),
    createdAt: "2025-11-01T00:00:00Z",
    lastUsedAt: "2026-01-01T00:00:00Z",
  });
  const capture = sessionPicker(w);
  w.env.RESUME_PICKER_EXIT = "99";
  for (const flag of ["--latest", "-l", "--l"]) {
    write(file, JSON.stringify(data));
    w.rl(["resume", flag], { cwd: w.a });
    assert.deepEqual(w.calls().at(-1).argv.slice(1), ["--resume", newest]);
    write(file, JSON.stringify(data));
    w.rl(["resume", "codex", flag], { cwd: w.a });
    assert.deepEqual(w.calls().at(-1).argv.slice(1), ["resume", codex]);
  }
  assert.ok(!fs.existsSync(capture));
  assert.match(
    w.rl(["status", "--workspace", "--latest"], { cwd: w.a, ok: false }).stderr,
    /only supported by rl resume/,
  );
});

test("canceling or receiving an invalid session selection never launches or updates usage", (t) => {
  const w = new Workspace(t);
  for (const agent of ["codex", "claude"])
    w.rl(["agent", "save", agent, randomUUID()], { cwd: w.a });
  const file = path.join(w.status().stateDirectory, "instance.json"),
    before = read(file);
  sessionPicker(w);
  for (const code of ["1", "130"]) {
    w.env.RESUME_PICKER_EXIT = code;
    w.rl(["resume"], { cwd: w.a });
  }
  w.env.RESUME_PICKER_EXIT = "2";
  assert.match(
    w.rl(["resume"], { cwd: w.a, ok: false }).stderr,
    /Session selector failed/,
  );
  delete w.env.RESUME_PICKER_EXIT;
  w.env.RESUME_PICKER_OUTPUT = `claude:${randomUUID()}`;
  assert.match(
    w.rl(["resume"], { cwd: w.a, ok: false }).stderr,
    /unknown selection/,
  );
  assert.equal(read(file), before);
  assert.ok(!fs.existsSync(w.log));
});

test("a session removed or workspace branch changed during selection cannot launch", (t) => {
  const w = new Workspace(t),
    codex = randomUUID(),
    claude = randomUUID();
  w.rl(["agent", "save", "codex", codex], { cwd: w.a });
  w.rl(["agent", "save", "claude", claude], { cwd: w.a });
  const file = path.join(w.status().stateDirectory, "instance.json"),
    before = read(file);
  w.env.RESUME_INSTANCE_FILE = file;
  w.stub(
    "fzf",
    "const fs=require('node:fs');const input=fs.readFileSync(0,'utf8');const data=JSON.parse(fs.readFileSync(process.env.RESUME_INSTANCE_FILE,'utf8'));data.sessions.claude=[];fs.writeFileSync(process.env.RESUME_INSTANCE_FILE,JSON.stringify(data));console.log(input.trimEnd().split('\\n').find(line=>line.startsWith('claude:')));",
  );
  assert.match(
    w.rl(["resume"], { cwd: w.a, ok: false }).stderr,
    /No claude session recorded/,
  );
  write(file, before);
  w.stub(
    "fzf",
    "const fs=require('node:fs');const input=fs.readFileSync(0,'utf8');require('node:child_process').execFileSync('git',['checkout','-qb','switched-during-selection']);console.log(input.trimEnd().split('\\n')[0]);",
  );
  assert.match(
    w.rl(["resume"], { cwd: w.a, ok: false }).stderr,
    /branch changed during session selection/,
  );
  assert.ok(!fs.existsSync(w.log));
});

test("bare resume with no sessions reports how to save one", (t) => {
  const w = new Workspace(t);
  assert.match(
    w.rl(["resume"], { cwd: w.a, ok: false }).stderr,
    /No session recorded.*rl agent save/,
  );
  w.rl(["resume", "invalid-agent"], { cwd: w.a, ok: false });
  assert.ok(!fs.existsSync(w.log));
});

test("resume opens the worktree’s saved conversation on its current hotfix branch", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  w.rl(["agent", "save", "codex", sid], { cwd: w.a });
  w.git(w.a, "switch", "-c", "hotfix");
  const head = w.git(w.a, "rev-parse", "HEAD");
  const result = w.rl(["resume"], { cwd: w.a });
  assert.match(result.stderr, /Resuming on checked-out branch hotfix/);
  assert.deepEqual(w.calls().at(-1).argv.slice(1), ["resume", sid]);
  w.hook("codex", sid, {
    event: "PreToolUse",
    extra: { tool_name: "Bash", tool_input: { command: "git status" } },
  });
  assert.equal(w.git(w.a, "branch", "--show-current"), "hotfix");
  assert.equal(w.git(w.a, "rev-parse", "HEAD"), head);
});
