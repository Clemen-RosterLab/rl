import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { CLI, Workspace } from "./helpers.js";
import { dashboardServer } from "../dist/dashboard/service.js";
import { dashboardGroups } from "../dist/dashboard/snapshot.js";
import { attempt, observeLaunch } from "../dist/dashboard/attempt.js";
import { codex } from "../dist/agent-codex.js";
import { claude } from "../dist/agent-claude.js";
import { recordActivity, type Tracking } from "../dist/activity.js";
import type { Snapshot } from "../dist/dashboard/model.js";

test("loopback API authenticates reads, reports coarse session observations, and rotates epochs across restarts", async (t) => {
  const w = new Workspace(t);
  const credentials = path.join(w.root, "private");
  const session = randomUUID();
  w.hook("codex", session);
  async function listen() {
    const s = dashboardServer(w.state, credentials);
    await new Promise<void>((resolve, reject) =>
      s.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    t.after(() => {
      s.closeAllConnections();
      s.close();
    });
    return "http://127.0.0.1:" + (s.address() as AddressInfo).port;
  }
  const url = await listen(),
    tokenFile = path.join(credentials, "token");
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  const headers = {
    Authorization: "Bearer " + fs.readFileSync(tokenFile, "utf8").trim(),
  };
  assert.equal((await fetch(url + "/v1/agents")).status, 401);
  assert.equal(
    (await fetch(url + "/v1/agents", { method: "POST", headers })).status,
    405,
  );
  assert.equal((await fetch(url + "/v1/other", { headers })).status, 404);
  const snap = (await (
    await fetch(url + "/v1/agents", { headers })
  ).json()) as Snapshot;
  assert.equal(snap.groups[0].agents[0].state, "unknown");
  assert.equal(snap.groups[0].agents[0].sessionId, session);
  assert.ok(!JSON.stringify(snap).includes(headers.Authorization.slice(7)));
  const next = (await (
    await fetch((await listen()) + "/v1/status", { headers })
  ).json()) as Snapshot;
  assert.equal(next.host.id, snap.host.id);
  assert.notEqual(next.epoch, snap.epoch);
  const probe = dashboardServer(w.state, credentials);
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const child = spawn(
    CLI,
    ["dashboard", "serve", "--name", "fixture", "--port", String(port)],
    {
      cwd: w.root,
      env: { ...w.env, HOME: w.root },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const closed = once(child, "close");
  t.after(() => child.kill("SIGTERM"));
  const ready = await Promise.race([once(child.stderr, "data"), closed]);
  assert.match(String(ready[0]), /RL Agents listening/);
  const cliToken = fs
    .readFileSync(path.join(w.root, ".rl", "dashboard", "token"), "utf8")
    .trim();
  const api = await fetch("http://127.0.0.1:" + port + "/v1/agents", {
    headers: { Authorization: "Bearer " + cliToken },
  });
  assert.equal(((await api.json()) as Snapshot).host.name, "fixture");
  child.kill("SIGTERM");
  assert.equal((await closed)[0], 0);
});

test("supervisor observations survive offline execution and distinguish attempts from resumed sessions", async (t) => {
  const w = new Workspace(t);
  const repo = fs.readdirSync(w.state).find((n) => /^[a-z0-9]{24}$/.test(n))!;
  const dir = path.join(
    w.state,
    repo,
    fs
      .readdirSync(path.join(w.state, repo))
      .find((n) => /^[a-z0-9-]{36}$/.test(n))!,
  );
  const sessionId = randomUUID(),
    role = "writer-1";
  const a = attempt(dir, { role, phase: "implementation", sessionId });
  const b = attempt(dir, { role, phase: "review", sessionId });
  try {
    a.update("running", "Tool started");
    assert.notEqual(a.id, b.id);
    b.wait("Confirm the requested extension?");
    const waiting = dashboardGroups(w.state, 0).groups[0].agents.find(
      (r) => r.id === b.id,
    );
    assert.equal(waiting?.state, "waiting for input");
    assert.equal(waiting.question, "Confirm the requested extension?");
    assert.equal(
      dashboardGroups(w.state, Date.now() + 1).groups[0].agents.find(
        (r) => r.id === a.id,
      )?.state,
      "unknown",
    );
    for (let n = 0; n < 12; n++) a.update("running", "Tool finished");
  } finally {
    a.end("finished", "Assignment complete");
    b.end("finished", "Request changes", "needs changes");
  }
  const rows = dashboardGroups(w.state, Date.now() + 1000).groups[0].agents;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sessionId, sessionId);
  assert.equal(rows.find((r) => r.id === a.id)?.review, undefined);
  assert.equal(rows.find((r) => r.id === b.id)?.review, "needs changes");
  assert.ok(rows.every((r) => r.history.length <= 8 && r.state === "finished"));
  // A regular file obstructs all observation writes. The harness result survives.
  const blocked = path.join(w.root, "blocked");
  fs.writeFileSync(blocked, "");
  assert.equal(
    (
      await observeLaunch(
        path.join(blocked, "instance.json"),
        "codex",
        sessionId,
        async (_, started) => {
          started();
          return { code: 17 };
        },
      )
    ).code,
    17,
  );
});

test("only explicit permission notifications set pending input and a subsequent tool event clears it", () => {
  const data: Tracking = {};
  const sid = randomUUID();
  const receive = (event: string, kind?: string) =>
    recordActivity(
      data,
      "claude",
      claude.parse({
        cwd: "/tmp",
        session_id: sid,
        hook_event_name: event,
        notification_type: kind,
      }),
      new Date().toISOString(),
    );
  assert.equal(
    codex.parse({
      cwd: "/tmp",
      session_id: sid,
      hook_event_name: "PermissionRequest",
    }).pendingPermission,
    true,
  );
  receive("Notification", "idle_prompt");
  assert.equal(data.activity?.claude?.[0].pendingPermission, undefined);
  receive("Notification", "permission_prompt");
  assert.equal(data.activity?.claude?.[0].pendingPermission, true);
  receive("PreToolUse");
  assert.equal(data.activity?.claude?.[0].pendingPermission, undefined);
});

test("dashboard caps retained agents, strips extra payloads and preserves explicit stage checks and consultations", (t) => {
  const w = new Workspace(t);
  const repo = fs.readdirSync(w.state).find((s) => s.length === 24)!;
  const key = fs
    .readdirSync(path.join(w.state, repo))
    .find((s) => s.length === 36)!;
  const dir = path.join(w.state, repo, key);
  const folder = path.join(dir, "observations");
  fs.mkdirSync(folder);
  const stamp = new Date().toISOString();
  for (let i = 0; i < 70; i++) {
    const id = randomUUID();
    fs.writeFileSync(
      path.join(folder, id + ".json"),
      JSON.stringify({
        id,
        attemptId: id,
        role: "session",
        state: "finished",
        observedAt: stamp,
        history: [],
        env: { SECRET: "should never be exported" },
      }),
    );
  }
  const id = randomUUID(),
    workflow = path.join(dir, "workflow-runs", id);
  fs.mkdirSync(workflow, { recursive: true });
  fs.writeFileSync(
    path.join(workflow, "run.json"),
    JSON.stringify({
      id,
      createdAt: stamp,
      updatedAt: stamp,
      workflow: "writer-reviewer",
      owner: { agent: "codex", sessionId: randomUUID() },
      status: "running",
      evaluation: { verdict: "fix-required" },
      collaboration: {
        consultations: [
          { from: "writer", to: "reviewer", question: "Which format?" },
        ],
      },
      stages: [
        { id: "writer", status: "running", attempts: 2, startedAt: stamp },
        {
          id: "check",
          status: "completed",
          attempts: 1,
          check: { exitCode: 0, stdout: "should never be exported" },
        },
      ],
    }),
  );
  const snapshot = dashboardGroups(w.state, 0);
  assert.ok(snapshot.truncated);
  assert.equal(snapshot.groups.find((g) => g.id === key)?.agents.length, 64);
  const run = snapshot.groups.find((g) => g.id === id)!;
  assert.equal(run.review, "fix-required");
  assert.equal(
    run.agents.find((a) => a.id === "writer")?.question,
    "Which format?",
  );
  assert.equal(
    run.agents.find((a) => a.id === "check")?.result,
    "Check exited with code 0",
  );
  assert.ok(!JSON.stringify(snapshot).includes("should never be exported"));
});
