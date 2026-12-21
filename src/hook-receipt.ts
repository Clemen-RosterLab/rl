import fs from "node:fs";
import path from "node:path";
import { canonical, writeJson } from "./common.js";
import { HookHealthSchema } from "./schemas/instance.js";
import type { Instance } from "./store.js";

const directoryName = ".rl-hook-status";

// This is a delivery diagnostic only. Workspace files never supply session
// ownership, resume history, workflow requests, or instructions to RL.
export function writeCodexReceipt(data: Instance, event: string, at: string) {
  const directory = path.join(data.worktree, directoryName);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (canonical(directory) !== directory)
    throw new Error("Workspace hook status directory is a symlink");
  try {
    fs.writeFileSync(path.join(directory, ".gitignore"), "*\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  writeJson(path.join(directory, "codex.json"), { key: data.key, event, at });
}

export function readCodexReceipt(data: Instance) {
  const file = path.join(data.worktree, directoryName, "codex.json");
  try {
    if (canonical(file) !== file) return;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) return;
    const { key, event, at } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      key !== data.key ||
      typeof event !== "string" ||
      !/^[A-Za-z]+$/.test(event)
    )
      return;
    const parsed = HookHealthSchema.safeParse({ lastSuccess: { event, at } });
    return parsed.success ? parsed.data.lastSuccess : undefined;
  } catch {
    return;
  }
}
