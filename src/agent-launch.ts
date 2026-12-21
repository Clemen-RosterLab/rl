import { observeLaunch } from "./dashboard/attempt.js";
import fs from "node:fs";
import { agentAdapter } from "./agent-registry.js";
import { desktopAgent, desktopLaunch } from "./agent-desktop.js";
import { args, arity, execute } from "./common.js";
import {
  commandContext,
  contextOptions,
  resolveWorkspace,
} from "./command-context.js";
import { agentEnvironment } from "./workflow-config.js";
import { syncOnEntry } from "./sync.js";
import { contextText, Store } from "./store.js";

export interface LaunchOptions {
  mode?: "start" | "run";
  prompt?: string;
  cwd?: string;
  desktop?: boolean;
}

export async function launchAgent(
  store: Store,
  name: string,
  argv: string[] = [],
  options: LaunchOptions = {},
): Promise<number> {
  const adapter = agentAdapter(name);
  if (options.desktop) {
    desktopAgent(name);
    if (options.mode === "run" || options.prompt !== undefined || argv.length)
      throw new Error(
        "Use --desktop with agent start, without a prompt or forwarded terminal options",
      );
  }
  const [file, data] = await store.locked(() => store.current(options.cwd));
  const headless = options.mode === "run";
  const prompt = options.prompt ?? "";
  if (headless && !prompt.trim())
    throw new Error("Agent run requires a non-empty --prompt");
  if (!headless && options.prompt !== undefined)
    throw new Error("Use agent run for --prompt");
  const command = options.desktop
    ? desktopLaunch(name, data.worktree).command
    : headless
      ? adapter.runArgs(prompt, argv)
      : adapter.startArgs(argv);
  // A switch with --agent already refreshed the workspace before setup.
  if (options.mode === "start") await syncOnEntry(store, data);
  const invoke = (attemptId?: string, onSpawn?: () => void) =>
    execute(command, data.worktree, {
      onSpawn,
      interactive: !headless,
      terminalError: headless,
      env: {
        ...agentEnvironment(store.repo, data.worktree),
        RL_AGENT_HARNESS: adapter.name,
        ...(attemptId ? { RL_OBS_ATTEMPT: attemptId } : {}),
        RL_STATE_DIR: store.stateDir,
      },
    });
  const result = options.desktop
    ? await invoke()
    : await observeLaunch(file, adapter.name, undefined, invoke);
  if (headless) process.stdout.write(result.stdout);
  return result.code;
}

export async function handoff(
  store: Store,
  target?: string,
  cwd?: string,
): Promise<string> {
  const adapter = target ? agentAdapter(target) : undefined;
  return store.locked(() => {
    const [file, data] = store.current(cwd);
    return (
      [
        adapter
          ? `Handoff to ${adapter.name}. Start with: rl agent start ${adapter.name}`
          : "RL agent handoff",
        "Shared task notes follow. Agent conversations remain in their original sessions.",
        contextText(file, data),
      ].join("\n\n") + "\n"
    );
  });
}

export async function main(argv: string[]): Promise<number> {
  const separator = argv.indexOf("--");
  const extra = separator < 0 ? [] : argv.slice(separator + 1);
  const { values, positionals } = args(
    separator < 0 ? argv : argv.slice(0, separator),
    [...contextOptions, "prompt", "workspace", "output"],
    ["stdout", "desktop"],
  );
  const context = commandContext(values);
  const target = resolveWorkspace(
    context,
    typeof values.workspace === "string" ? values.workspace : undefined,
  );
  const [command, name, ...rest] = positionals;
  arity(rest, 0);
  if (command === "handoff") {
    if (
      extra.length ||
      values.desktop ||
      values.prompt !== undefined ||
      (values.stdout && values.output !== undefined)
    )
      throw new Error(
        "Usage: rl agent handoff [agent] [--stdout | --output path]",
      );
    const text = await handoff(context.store, name, target.path);
    if (typeof values.output === "string")
      fs.writeFileSync(values.output, text, { flag: "wx", mode: 0o600 });
    else process.stdout.write(text);
    return 0;
  }
  if (
    (command !== "start" && command !== "run") ||
    !name ||
    values.output !== undefined ||
    values.stdout
  )
    throw new Error(
      "Usage: rl agent start <codex|claude|agy|opencode> [-- args] | run <agent> --prompt text [-- args]",
    );
  return launchAgent(context.store, name, extra, {
    mode: command,
    prompt: typeof values.prompt === "string" ? values.prompt : undefined,
    cwd: target.path,
    desktop: Boolean(values.desktop),
  });
}
