import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Workspace, read, readJson, write, sessionPicker } from "./helpers.js";

function hook(
  w: Workspace,
  event: string,
  sid: string,
  extra = {},
  cwd = w.a,
  owner = cwd,
  ok = true,
) {
  const groups = readJson(path.join(owner, ".agents/hooks.json"))[
    "rl-session-hooks"
  ][event];
  const command = groups.at(-1).command ?? groups.at(-1).hooks[0].command;
  return w.command(["/bin/sh", "-c", command], {
    cwd,
    ok,
    input: JSON.stringify({
      conversationId: sid,
      workspacePaths: [cwd],
      ...extra,
    }),
  });
}
function rpc(
  w: Workspace,
  name: string,
  input = {},
  server?: { command: string; args: string[] },
) {
  const result = w.command(
    server
      ? [server.command, ...server.args]
      : [path.join(import.meta.dirname, "../bin/rl"), "agent", "mcp"],
    {
      cwd: server ? w.b : w.a,
      input:
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "agy-test", version: "1" },
            },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name, arguments: input },
          },
        ]
          .map((value) => JSON.stringify(value))
          .join("\n") + "\n",
    },
  );
  const response = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
  assert.equal(response.result.isError, undefined, JSON.stringify(response));
  return JSON.parse(response.result.content[0].text);
}
function stub(w: Workspace) {
  w.env.AGY_CAPTURE = path.join(w.root, "agy-invocation.json");
  w.stub(
    "agy",
    `
const fs=require('node:fs'),args=process.argv.slice(2);
if(args.includes('--help')){console.log('Usage of agy: --print --conversation --prompt-interactive');process.exit(0);}
const input=fs.readFileSync(0,'utf8');fs.writeFileSync(process.env.AGY_CAPTURE,JSON.stringify({args,input,cwd:process.cwd(),ephemeral:process.env.RL_WORKFLOW_RUN}));
if(!args.includes('--input-format'))process.exit(Number(process.env.AGY_EXIT||0));
const sid=args.includes('--conversation')?args[args.indexOf('--conversation')+1]:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const result={conversation_id:process.env.AGY_WRONG_SESSION||sid,status:process.env.AGY_FAILURE?'ERROR':'SUCCESS',error:process.env.AGY_FAILURE?'Provider unavailable':undefined,response:'Completed'};
if(args.includes('--json-schema')){
const data=JSON.parse(JSON.parse(input).message.content.split('\\n\\n').at(-1));
result.structured_output={overview:'Summary grounded in supplied source',architecture:[],behavior:['Changed feature source'],testing:['No tests executed'],concerns:[],groups:[{title:'Feature',explanation:'Source changes',members:data.evidence.files.map(file=>file.id),concerns:[]}],review:{summary:'Independent review',complete:true,findings:[],limitations:[],checkRequests:[],routingLeads:[]}};
}
console.log(JSON.stringify({event:'init',conversation_id:sid}));console.log(JSON.stringify({event:'result',result}));
`,
  );
}

test("Antigravity hooks use native configuration and responses, preserve user hooks, and track only observed activity", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  const file = path.join(w.a, ".agents/hooks.json"),
    config = readJson(file);
  assert.equal(config.hooks, undefined);
  assert.equal(config["rl-session-hooks"].SessionStart[0].type, "command");
  assert.ok(Array.isArray(config["rl-session-hooks"].PreToolUse[0].hooks));
  config.custom = { Stop: [{ command: "custom-stop", timeout: 5 }] };
  write(file, JSON.stringify(config));
  w.rl(["setup", "adopt"], { cwd: w.a });
  const before = read(file);
  w.rl(["setup", "adopt"], { cwd: w.a });
  assert.equal(read(file), before);
  assert.deepEqual(readJson(file).custom, config.custom);
  const started = JSON.parse(hook(w, "SessionStart", sid).stdout);
  assert.match(started.injectSteps[0].ephemeralMessage, /agent=agy/);
  assert.equal(w.status().sessions.agy[0].id, sid);
  assert.match(
    w.rl(["status", "--workspace"], { cwd: w.a }).stdout,
    /Antigravity\s+1 saved/,
  );
  assert.equal(
    JSON.parse(w.rl(["status", "--json"], { cwd: w.a }).stdout).sessions.agy,
    1,
  );
  hook(w, "PreInvocation", sid);
  assert.equal(w.status().activity.agy[0].state, "working");
  hook(w, "Stop", sid, { fullyIdle: false });
  assert.equal(w.status().activity.agy[0].state, "working");
  assert.deepEqual(
    JSON.parse(hook(w, "Stop", sid, { fullyIdle: true }).stdout),
    { decision: "allow" },
  );
  assert.equal(w.status().activity.agy[0].state, "idle");
  stub(w);
  const doctor = JSON.parse(
    w.rl(["doctor", "agy", "--json"], { cwd: w.a }).stdout,
  ).agents[0];
  assert.equal(doctor.installed, true);
  assert.equal(doctor.launchVerified, true);
  assert.equal(doctor.delivery, "observed");
});

test("native Antigravity parent metadata removes unbound subagents from resume choices", (t) => {
  const w = new Workspace(t);
  const parent = randomUUID(),
    child = randomUUID(),
    nested = randomUUID();
  hook(w, "SessionStart", parent, { rootConversationId: parent });
  hook(w, "SessionStart", child);
  hook(w, "PreInvocation", child, { parentConversationId: parent });
  hook(w, "SessionStart", nested, { rootConversationId: parent });
  hook(w, "PreInvocation", child);
  const state = w.status();
  assert.deepEqual(
    state.sessions.agy.map((entry: { id: string }) => entry.id),
    [parent],
  );
  for (const id of [child, nested])
    assert.ok(
      state.activity.agy.some(
        (entry: { sessionId: string; resumable: boolean }) =>
          entry.sessionId === id && !entry.resumable,
      ),
    );
  stub(w);
  w.rl(["resume", "agy", "--latest"], { cwd: w.a });
  assert.ok(readJson(w.env.AGY_CAPTURE!).args.includes(parent));
});

test("resume repairs preexisting agy children using provider metadata and preserves unknown sessions", (t) => {
  const w = new Workspace(t),
    parent = randomUUID(),
    child = randomUUID(),
    unknown = randomUUID();
  for (const id of [parent, unknown, child]) hook(w, "SessionStart", id);
  const dir = w.env.RL_AGY_DATA_DIR!;
  fs.mkdirSync(dir);
  w.command(["sqlite3", path.join(dir, "conversation_summaries.db")], {
    input: `CREATE TABLE conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, nesting_depth INTEGER);
    INSERT INTO conversation_summaries VALUES ('${parent}',NULL,0), ('${child}','${parent}',1);`,
  });
  stub(w);
  w.rl(["resume", "agy", "--latest"], { cwd: w.a });
  assert.ok(readJson(w.env.AGY_CAPTURE!).args.includes(unknown));
  assert.deepEqual(
    w
      .status()
      .sessions.agy.map((s: { id: string }) => s.id)
      .sort(),
    [parent, unknown].sort(),
  );
  hook(w, "PreInvocation", child);
  assert.ok(
    !w.status().sessions.agy.some((s: { id: string }) => s.id === child),
  );
});

test("Antigravity rejects copied hooks, ambiguous mounted workspaces and sessions owned by another worktree", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  hook(w, "SessionStart", sid, {}, w.b);
  assert.match(
    hook(w, "SessionStart", randomUUID(), {}, w.b, w.a, false).stderr,
    /different RL instance/,
  );
  assert.match(
    hook(
      w,
      "SessionStart",
      randomUUID(),
      { workspacePaths: [w.a, w.b] },
      w.a,
      w.a,
      false,
    ).stderr,
    /exactly one absolute workspace/,
  );
  assert.match(
    hook(w, "SessionStart", sid, {}, w.a, w.a, false).stderr,
    /already belongs/,
  );
  assert.equal(w.status().sessions.agy, undefined);
  assert.equal(w.status(w.b).sessions.agy[0].id, sid);
  assert.ok(!fs.existsSync(w.log));
});

test("Antigravity remains optional in the default doctor report for existing Codex and Claude users", (t) => {
  const w = new Workspace(t);
  const git = w.command(["which", "git"]).stdout.trim();
  fs.unlinkSync(path.join(w.bin, "agy"));
  fs.unlinkSync(path.join(w.bin, "opencode"));
  fs.symlinkSync(git, path.join(w.bin, "git"));
  fs.symlinkSync(process.execPath, path.join(w.bin, "node"));
  w.env.PATH = w.bin;
  const result = JSON.parse(
    w.command(
      [
        process.execPath,
        path.join(import.meta.dirname, "../dist/cli.js"),
        "state",
        "--repo",
        w.repo,
        "--state-dir",
        w.state,
        "doctor",
        "--json",
      ],
      { cwd: w.a },
    ).stdout,
  );
  assert.deepEqual(
    result.agents.map((entry: { agent: string }) => entry.agent),
    ["codex", "claude"],
  );
});

test("Antigravity starts, runs, switches and resumes through the existing worktree/session commands", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  stub(w);
  w.rl(["agent", "start", "agy", "--", "--model", "test-model"], { cwd: w.a });
  assert.deepEqual(readJson(w.env.AGY_CAPTURE!).args, [
    "--model",
    "test-model",
  ]);
  w.rl(
    [
      "agent",
      "run",
      "agy",
      "--prompt",
      "A literal $(touch unexpected) prompt",
      "--",
      "--effort",
      "max",
    ],
    { cwd: w.a },
  );
  assert.deepEqual(readJson(w.env.AGY_CAPTURE!).args, [
    "--effort",
    "max",
    "--print",
    "A literal $(touch unexpected) prompt",
  ]);
  w.rl(["agent", "save", "agy", sid], { cwd: w.a });
  w.rl(["resume", "agy", "--latest"], { cwd: w.a });
  assert.deepEqual(readJson(w.env.AGY_CAPTURE!).args, ["--conversation", sid]);
  w.rl(["resume", "--latest"], { cwd: w.a });
  assert.deepEqual(readJson(w.env.AGY_CAPTURE!).args, ["--conversation", sid]);
  w.rl(["switch", "feature/a", "--agent", "agy"], { cwd: w.repo });
  assert.equal(readJson(w.env.AGY_CAPTURE!).cwd, w.a);
  assert.ok(!fs.existsSync(path.join(w.a, "unexpected")));
});

test("Antigravity MCP setup is workspace-local, idempotent and uniquely named, including after copying configuration", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  const a = path.join(w.a, ".agents/mcp_config.json"),
    b = path.join(w.b, ".agents/mcp_config.json");
  write(
    a,
    JSON.stringify({
      mcpServers: { other: { command: "unchanged" } },
      theme: "keep",
    }),
  );
  w.rl(["setup", "mcp", "agy"], { cwd: w.a });
  const before = read(a),
    config = readJson(a),
    name = `rl-${w.status().key}`;
  assert.equal(config.theme, "keep");
  assert.deepEqual(config.mcpServers.other, { command: "unchanged" });
  assert.equal(config.mcpServers[name].args.at(-1), w.a);
  w.rl(["setup", "mcp", "agy"], { cwd: w.a });
  assert.equal(read(a), before);
  assert.ok(!fs.existsSync(path.join(w.a, ".mcp.json")));
  const saved = rpc(
    w,
    "rl_session_save",
    { agent: "agy", sessionId: sid },
    config.mcpServers[name],
  );
  assert.equal(saved.agent, "agy");
  assert.equal(w.status().sessions.agy[0].id, sid);
  fs.copyFileSync(a, b);
  w.rl(["setup", "mcp", "agy"], { cwd: w.b });
  const copied = readJson(b);
  assert.equal(copied.mcpServers[name], undefined);
  const server = copied.mcpServers[`rl-${w.status(w.b).key}`];
  assert.equal(server.args.at(-1), w.b);
  assert.deepEqual(copied.mcpServers.other, { command: "unchanged" });
  assert.equal(read(a), before);
  const snapshot = JSON.parse(
    w.rl(["review", "feature/a", "--base", "develop", "--json"], {
      cwd: w.repo,
    }).stdout,
  ).snapshot;
  assert.equal(
    snapshot.complete,
    true,
    "Generated Antigravity MCP files must not prevent source review",
  );
});

test("Antigravity receives native workflow gates and can own configurable writer/reviewer/DRY workflows", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  w.rl(["workflow", "init", "--provider", "agy"], { cwd: w.a });
  const workflowFile = path.join(w.a, ".rl/agent-workflows.json");
  const workflows = readJson(workflowFile);
  for (const workflow of Object.values(workflows.workflows) as {
    triggers: { event: string; changes?: boolean }[];
  }[])
    workflow.triggers.push({ event: "before_finish", changes: true });
  write(workflowFile, JSON.stringify(workflows));
  write(path.join(w.a, "feature.ts"), "export const feature = 1;\n");
  hook(w, "SessionStart", sid);
  const gate = JSON.parse(
    hook(w, "PreToolUse", sid, {
      toolCall: {
        name: "write_to_file",
        args: { TargetFile: path.join(w.a, "feature.ts") },
      },
    }).stdout,
  );
  assert.equal(gate.decision, "deny");
  assert.match(gate.reason, /RL workflow requests/);
  const context = rpc(w, "rl_workflow_context", {
    agent: "agy",
    sessionId: sid,
  });
  assert.equal(context.agents.writer.provider, "agy");
  const started = rpc(w, "rl_workflow_start", {
    agent: "agy",
    sessionId: sid,
    base: "develop",
  });
  assert.equal(started.owner.agent, "agy");
  assert.equal(started.stages.length, 3);
  const stop = JSON.parse(hook(w, "Stop", sid, { fullyIdle: true }).stdout);
  assert.equal(stop.decision, "continue");
  const children = [randomUUID(), randomUUID(), randomUUID()];
  // Antigravity emits SessionStart before its parent can bind the returned UUID.
  hook(w, "SessionStart", children[0]);
  const roles = ["writer", "reviewer", "dry"];
  const claims = roles.map((step) =>
    rpc(w, "rl_workflow_claim", {
      agent: "agy",
      sessionId: sid,
      run: started.id,
      step,
    }),
  );
  for (let i = 0; i < claims.length; i++)
    rpc(w, "rl_workflow_bind", {
      agent: "agy",
      sessionId: sid,
      run: started.id,
      step: roles[i],
      claim: claims[i].claim,
      childId: children[i],
    });
  // No post-bind child hook is needed to remove the premature session.
  assert.deepEqual(
    w.status().sessions.agy.map((session: { id: string }) => session.id),
    [sid],
  );
  const peer = JSON.parse(hook(w, "PreInvocation", children[0]).stdout);
  assert.match(
    peer.injectSteps[0].ephemeralMessage,
    /bound native RL peer writer/,
  );
  assert.ok(peer.injectSteps[0].ephemeralMessage.includes(`sessionId=${sid}`));
  const peerEdit = JSON.parse(
    hook(w, "PreToolUse", children[0], {
      toolCall: {
        name: "write_to_file",
        args: { TargetFile: path.join(w.a, "feature.ts") },
      },
    }).stdout,
  );
  assert.equal(
    peerEdit.decision,
    "allow",
    "A bound writer must not recursively create another workflow",
  );
  assert.equal(
    JSON.parse(hook(w, "Stop", children[0], { fullyIdle: true }).stdout)
      .decision,
    "allow",
  );
  const status = w.status();
  assert.deepEqual(
    status.sessions.agy.map((session: { id: string }) => session.id),
    [sid],
  );
  assert.equal(
    status.activity.agy.find(
      (item: { sessionId: string }) => item.sessionId === children[0],
    ).childId,
    children[0],
  );
  assert.ok(
    !fs.existsSync(w.log),
    "Native workflow coordination must not launch provider processes",
  );
});

test("Antigravity resume repairs premature child sessions and keeps parents across hook and workflow retention", (t) => {
  const w = new Workspace(t),
    parent = randomUUID(),
    olderParent = randomUUID(),
    child = randomUUID();
  stub(w);
  hook(w, "SessionStart", olderParent);
  hook(w, "SessionStart", parent);
  const run = rpc(w, "rl_workflow_start", {
    agent: "agy",
    sessionId: parent,
    base: "develop",
  });
  const claimed = rpc(w, "rl_workflow_claim", {
    agent: "agy",
    sessionId: parent,
    run: run.id,
    step: "writer",
  });
  hook(w, "SessionStart", child);
  rpc(w, "rl_workflow_bind", {
    agent: "agy",
    sessionId: parent,
    run: run.id,
    step: "writer",
    claim: claimed.claim,
    childId: child,
  });
  const directory = w.status().stateDirectory,
    file = path.join(directory, "instance.json");
  // Reproduce an older RL record: the child was bound, but never sent another hook.
  const polluted = readJson(file);
  polluted.activity.agy = polluted.activity.agy.filter(
    (entry: { sessionId: string }) => entry.sessionId !== child,
  );
  polluted.sessions.agy.push({
    id: child,
    createdAt: "2099-01-01T00:00:00Z",
    lastUsedAt: "2099-01-01T00:00:00Z",
  });
  write(file, JSON.stringify(polluted));
  w.rl(["resume", "agy", "--latest"], { cwd: w.a });
  assert.deepEqual(readJson(w.env.AGY_CAPTURE!).args, [
    "--conversation",
    parent,
  ]);
  const capture = sessionPicker(w);
  w.env.RESUME_PICKER_ID = olderParent;
  w.rl(["resume", "agy"], { cwd: w.a });
  assert.ok(!readJson(capture).input.includes(child));
  assert.ok(readJson(capture).input.includes(parent));
  assert.deepEqual(readJson(w.env.AGY_CAPTURE!).args, [
    "--conversation",
    olderParent,
  ]);
  // A later hook after the bound run has been pruned cannot resurrect a child.
  fs.rmSync(path.join(directory, "workflow-runs", run.id), { recursive: true });
  hook(w, "SessionStart", child);
  hook(w, "PreInvocation", child);
  assert.ok(
    !w
      .status()
      .sessions.agy.some((entry: { id: string }) => entry.id === child),
  );
  w.rl(["agent", "save", "agy", child], { cwd: w.a, ok: false });
  assert.deepEqual(readJson(w.env.AGY_CAPTURE!).args, [
    "--conversation",
    olderParent,
  ]);
});

test("a child classified while the resume picker is open cannot be launched", (t) => {
  const w = new Workspace(t),
    parent = randomUUID(),
    child = randomUUID();
  hook(w, "SessionStart", parent);
  hook(w, "SessionStart", child);
  const file = path.join(w.status().stateDirectory, "instance.json");
  w.env.RESUME_INSTANCE_FILE = file;
  w.env.RESUME_CHILD = child;
  w.stub(
    "fzf",
    `const fs=require('node:fs');fs.readFileSync(0,'utf8');const file=process.env.RESUME_INSTANCE_FILE;const data=JSON.parse(fs.readFileSync(file,'utf8'));for(const activity of data.activity.agy){if(activity.sessionId===process.env.RESUME_CHILD){activity.childId=activity.sessionId;activity.resumable=false;}}fs.writeFileSync(file,JSON.stringify(data));console.log('agy:'+process.env.RESUME_CHILD);`,
  );
  assert.match(
    w.rl(["resume", "agy"], { cwd: w.a, ok: false }).stderr,
    /No agy session recorded/,
  );
  assert.ok(!fs.existsSync(w.log));
  assert.deepEqual(
    w.status().sessions.agy.map((entry: { id: string }) => entry.id),
    [parent],
  );
});

test("AGY binding rejects the parent and conversations owned by another worktree", (t) => {
  const w = new Workspace(t),
    parent = randomUUID(),
    foreign = randomUUID();
  hook(w, "SessionStart", parent);
  hook(w, "SessionStart", foreign, {}, w.b);
  const run = rpc(w, "rl_workflow_start", {
    agent: "agy",
    sessionId: parent,
    base: "develop",
  });
  const claim = rpc(w, "rl_workflow_claim", {
    agent: "agy",
    sessionId: parent,
    run: run.id,
    step: "writer",
  });
  for (const childId of [parent, foreign, "friendly-role-name"])
    w.rl(
      [
        "workflow",
        "bind",
        run.id,
        "--file",
        "-",
        "--agent",
        "agy",
        "--session",
        parent,
      ],
      {
        cwd: w.a,
        input: JSON.stringify({ step: "writer", claim: claim.claim, childId }),
        ok: false,
      },
    );
  assert.equal(w.status().sessions.agy[0].id, parent);
  assert.equal(w.status(w.b).sessions.agy[0].id, foreign);
  const saved = readJson(
    path.join(w.status().stateDirectory, "workflow-runs", run.id, "run.json"),
  );
  assert.equal(saved.stages[0].childId, undefined);
});

test("Antigravity feedback uses the exact saved conversation, validates native completion, and retains failed requests", (t) => {
  const w = new Workspace(t),
    sid = randomUUID();
  stub(w);
  w.rl(["agent", "save", "agy", sid], { cwd: w.a });
  const body = "Reuse the helper. Literal $(touch unexpected) stays text.";
  const send = (extra: string[] = [], ok = true) =>
    JSON.parse(
      w.rl(
        [
          "feedback",
          "feature/a",
          "--message",
          body,
          "--agent",
          "agy",
          "--session",
          sid,
          "--send",
          "--json",
          ...extra,
        ],
        { cwd: w.repo, ok },
      ).stdout,
    );
  const delivered = send();
  assert.equal(delivered.status, "delivered");
  const capture = readJson(w.env.AGY_CAPTURE!);
  assert.equal(capture.cwd, w.a);
  assert.equal(capture.args[capture.args.indexOf("--conversation") + 1], sid);
  assert.equal(capture.args.includes("--continue"), false);
  assert.equal(capture.args.includes("--print"), false);
  assert.match(
    JSON.parse(capture.input).message.content,
    /Literal \$\(touch unexpected\)/,
  );
  w.env.AGY_FAILURE = "1";
  const failed = send([], false);
  assert.equal(failed.status, "failed");
  assert.equal(failed.text, body);
  delete w.env.AGY_FAILURE;
  w.env.AGY_WRONG_SESSION = randomUUID();
  assert.match(send([], false).error, /selected conversation/);
  delete w.env.AGY_WRONG_SESSION;
  const retry = JSON.parse(
    w.rl(
      [
        "feedback",
        "feature/a",
        "--retry",
        failed.id,
        "--resume",
        "--agent",
        "agy",
        "--session",
        sid,
        "--json",
      ],
      { cwd: w.repo },
    ).stdout,
  );
  assert.equal(retry.status, "opened");
  const resumed = readJson(w.env.AGY_CAPTURE!);
  assert.ok(resumed.args.includes("--prompt-interactive"));
  assert.ok(resumed.args.at(-1).includes(body));
  assert.ok(!fs.existsSync(path.join(w.a, "unexpected")));
});

test("Antigravity independent reviews use immutable evidence, plan mode and validated structured streaming output", (t) => {
  const w = new Workspace(t);
  stub(w);
  write(path.join(w.a, "feature.ts"), "export const feature = 1;\n");
  const command = [
    "review",
    "feature/a",
    "--base",
    "develop",
    "--summary",
    "--provider",
    "agy",
    "--json",
  ];
  const result = JSON.parse(w.rl(command, { cwd: w.repo }).stdout);
  assert.equal(result.analysis.provider, "agy");
  assert.equal(result.analysis.snapshot, result.snapshot.id);
  const invocation = readJson(w.env.AGY_CAPTURE!);
  assert.equal(invocation.args[invocation.args.indexOf("--mode") + 1], "plan");
  assert.equal(
    invocation.args.includes("--dangerously-skip-permissions"),
    false,
  );
  assert.equal(invocation.ephemeral, result.snapshot.id);
  assert.match(
    JSON.parse(invocation.input).message.content,
    /export const feature/,
  );
  const current = JSON.parse(
    w.rl(["review", "feature/a", "--json"], { cwd: w.repo }).stdout,
  );
  assert.equal(current.review.approval, undefined);
  assert.equal(current.review.checkpoints.length, 0);
  assert.equal(w.status().sessions.agy, undefined);
  w.env.AGY_FAILURE = "1";
  const failure = JSON.parse(w.rl(command, { cwd: w.repo }).stdout);
  assert.equal(failure.analysis, null);
  assert.match(failure.error, /Provider unavailable/);
});

test("Antigravity journals the explicit prompt once across model invocations and extracts only response text", (t) => {
  const w = new Workspace(t);
  const sid = randomUUID();
  const transcriptPath = path.join(
    w.env.RL_AGY_DATA_DIR!,
    "brain",
    sid,
    ".system_generated/logs/transcript.jsonl",
  );
  const rows = [
    {
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      content: "Inspect this issue.",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "Verified the fix.",
      thinking: "private reasoning",
    },
  ];
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  write(transcriptPath, rows.map((row) => JSON.stringify(row)).join("\n"));
  const extra = { transcriptPath, lastUserInput: "Inspect this issue." };
  hook(w, "PreInvocation", sid, { ...extra, invocationNum: 0 });
  hook(w, "PreInvocation", sid, { ...extra, invocationNum: 1 });
  hook(w, "Stop", sid, { ...extra, fullyIdle: true });
  const folder = w.rl(["notes", "sessions"], { cwd: w.a }).stdout.trim();
  const journal = read(path.join(folder, "agy-" + sid + ".md"));
  assert.equal(journal.split("Inspect this issue.").length, 2);
  assert.match(journal, /Verified the fix/);
  assert.doesNotMatch(journal, /private reasoning/);
});
