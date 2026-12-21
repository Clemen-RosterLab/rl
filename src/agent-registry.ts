import { spawnSync } from "node:child_process";
import path from "node:path";
import { AGENTS, type Agent } from "./agents.js";
import { codex } from "./agent-codex.js";
import { claude } from "./agent-claude.js";
import { agy } from "./agent-agy.js";
import { opencode } from "./agent-opencode.js";
export const adapters = { codex, claude, agy, opencode };
export function agentAdapter(name: string) {
  if (
    name !== "codex" &&
    name !== "claude" &&
    name !== "agy" &&
    name !== "opencode"
  )
    throw new Error("Agent must be codex, claude, agy or opencode");
  return adapters[name];
}

// A native CLI may be started outside rl. Inspect only the executable names
// in our parent chain so unrelated sessions in the same worktree are ignored.
export function currentHarness(): Agent | undefined {
  const launched = AGENTS.find(
    (agent) => agent === process.env.RL_AGENT_HARNESS,
  );
  if (launched) return launched;
  let pid = process.ppid;
  while (pid > 1) {
    const ps = spawnSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "ppid=", "-o", "comm="],
      { encoding: "utf8" },
    );
    const parent = ps.stdout?.trim().match(/^(\d+)\s+(.+)$/);
    if (!parent || Number(parent[1]) === pid) break;
    const executable = path.basename(parent[2]).toLowerCase();
    const agent = AGENTS.find((name) => name === executable);
    if (agent) return agent;
    pid = Number(parent[1]);
  }
  if (process.env.CLAUDECODE === "1") return "claude";
  if (process.env.OPENCODE === "1" || process.env.OPENCODE === "true")
    return "opencode";
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID)
    return "codex";
}
