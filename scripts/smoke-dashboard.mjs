// Opt-in: launches one real, ephemeral, read-only Codex turn in a disposable repo.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dashboardServer } from "../dist/dashboard/service.js";
const cli = fileURLToPath(new URL("../bin/rl", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "rl-dashboard-smoke-"));
const cwd = path.join(root, "repo"),
  state = path.join(root, "state"),
  priv = path.join(root, "credential");
fs.mkdirSync(cwd);
const env = {
  ...process.env,
  RL_CONFIG: path.join(root, "config.toml"),
  RL_REPO_ROOT: cwd,
  RL_REPO_NAME: "smoke",
  RL_STATE_DIR: state,
  RL_WORKTREE_DIR: path.join(root, "worktrees"),
  RL_PR_OFFLINE: "1",
};
fs.writeFileSync(env.RL_CONFIG, "");
let server = dashboardServer(state, priv, "smoke");
let child, deadline;
try {
  const exec = (cmd, args) =>
    execFileSync(cmd, args, { cwd, env, stdio: "pipe" });
  exec("git", ["init", "-q", "-b", "smoke"]);
  exec("git", [
    "-c",
    "user.name=smoke",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "fixture",
  ]);
  exec(cli, ["setup", "adopt"]);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = () => "http://127.0.0.1:" + server.address().port + "/v1/agents";
  const headers = {
    Authorization:
      "Bearer " + fs.readFileSync(path.join(priv, "token"), "utf8").trim(),
  };
  child = spawn(
    cli,
    [
      "agent",
      "run",
      "codex",
      "--prompt",
      "Reply with exactly OK. Do not use any tools.",
      "--",
      "--sandbox",
      "read-only",
      "--ephemeral",
    ],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = once(child, "close");
  let output = "";
  child.stdout.on("data", (b) => (output += b));
  child.stderr.resume();
  deadline = setTimeout(() => child.kill("SIGTERM"), 90000);
  const states = new Set();
  let activeId;
  while (child.exitCode === null && child.signalCode === null) {
    const s = await (await fetch(url(), { headers })).json();
    for (const a of s.groups.flatMap((g) => g.agents)) states.add(a.state);
    const active = s.groups
      .flatMap((g) => g.agents)
      .find((a) => a.state === "running");
    if (active) {
      activeId = active.attemptId;
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const [code] = await exited;
  assert.ok(activeId, "Expected a live attempt before stopping the dashboard");
  server = dashboardServer(state, priv, "smoke");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const snapshot = await (await fetch(url(), { headers })).json();
  const agent = snapshot.groups
    .flatMap((g) => g.agents)
    .find((a) => a.attemptId);
  console.log(
    "Observed during execution:",
    [...states].join(", ") || "completed before poll",
  );
  console.log(
    "Recorded history:",
    agent?.history.map((h) => h.text).join(" → "),
  );
  console.log("Harness exit:", code, "Recorded state:", agent?.state);
  assert.equal(code, 0, "Real Codex execution did not complete successfully");
  assert.equal(agent?.state, "finished");
  assert.equal(agent.attemptId, activeId);
  console.log(
    "The same attempt completed while the dashboard service was stopped.",
  );
  assert.match(output, /\bOK\b/);
} finally {
  clearTimeout(deadline);
  if (child && child.exitCode === null && child.signalCode === null)
    child.kill("SIGTERM");
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}
