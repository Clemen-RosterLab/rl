import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import lockfile from "proper-lockfile";
import { UsageError } from "./errors.js";
import { readJsonObject } from "./json.js";
import { executableError } from "./dependencies.js";

export const now = (): string => new Date().toISOString();
export const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
export const json = (data: unknown): void =>
  console.log(JSON.stringify(data, null, 2));
export function canonical(value: string): string {
  const absolute = path.resolve(value);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    if (
      !["ENOENT", "ENOTDIR"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
    const parent = path.dirname(absolute);
    return parent === absolute
      ? absolute
      : path.join(canonical(parent), path.basename(absolute));
  }
}
export const expandHome = (value: string): string =>
  value === "~"
    ? os.homedir()
    : value.startsWith("~/")
      ? path.join(os.homedir(), value.slice(2))
      : value;
export function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    !!relative &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}
export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
  ])
    delete env[key];
  return env;
}
export function run(argv: string[], cwd: string, raw = false): string {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd,
    encoding: "utf8",
    env: argv[0] === "git" ? gitEnv() : process.env,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw executableError(result.error, argv[0], cwd);
  if (result.status !== 0)
    throw new Error(
      result.stderr.trim() || `Command failed: ${argv.join(" ")}`,
    );
  return raw ? result.stdout : result.stdout.trim();
}
export const git = (cwd: string, ...args: string[]): string =>
  run(["git", "-C", cwd, ...args], cwd);
export const gitRaw = (cwd: string, ...args: string[]): string =>
  run(["git", "-C", cwd, ...args], cwd, true);
export interface CommandResult {
  signal?: string;
  code: number;
  stdout: string;
  stderr: string;
}
export async function execute(
  argv: string[],
  cwd: string,
  options: {
    input?: string;
    interactive?: boolean;
    terminalError?: boolean;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    abortGraceMs?: number;
    maxOutputBytes?: number;
    processGroup?: boolean;
    onSpawn?: () => void;
  } = {},
): Promise<CommandResult> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: options.env ?? (argv[0] === "git" ? gitEnv() : process.env),
      detached: options.processGroup,
      stdio: options.interactive
        ? "inherit"
        : ["pipe", "pipe", options.terminalError ? "inherit" : "pipe"],
    });
    if (options.onSpawn) child.once("spawn", options.onSpawn);
    let stdout = "",
      stderr = "";
    let outputBytes = 0;
    let overflow = false;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const kill = (signal: NodeJS.Signals) => {
      if (
        !options.processGroup &&
        (child.exitCode !== null || child.signalCode !== null)
      )
        return;
      try {
        if (options.processGroup && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM" && options.processGroup) child.kill(signal);
        else if (code !== "ESRCH") throw error;
      }
    };
    const abort = () => {
      if (options.abortGraceMs === 0) {
        kill("SIGKILL");
        return;
      }
      kill("SIGTERM");
      forceKill ??= setTimeout(
        () => kill("SIGKILL"),
        options.abortGraceMs ?? 1000,
      );
      forceKill.unref();
    };
    const append = (chunk: Buffer, target: "stdout" | "stderr") => {
      outputBytes += chunk.length;
      if (options.maxOutputBytes && outputBytes > options.maxOutputBytes) {
        overflow = true;
        abort();
      } else if (target === "stdout") stdout += chunk;
      else stderr += chunk;
    };
    child.stdout?.on("data", (chunk) => {
      append(chunk, "stdout");
    });
    child.stderr?.on("data", (chunk) => {
      append(chunk, "stderr");
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
    const interrupt = () => kill("SIGINT");
    const terminate = () => kill("SIGTERM");
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    const cleanup = () => {
      if (forceKill) clearTimeout(forceKill);
      if (deadline) clearTimeout(deadline);
      options.signal?.removeEventListener("abort", abort);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    };
    child.on("error", (error) => {
      cleanup();
      reject(executableError(error, argv[0], cwd));
    });
    child.on("close", (code, signal) => {
      cleanup();
      if (overflow) {
        reject(new Error("Command output exceeded the configured size limit"));
        return;
      }
      resolve({
        code: timedOut
          ? 124
          : (code ?? 128 + (os.constants.signals[signal!] ?? 1)),
        ...(signal ? { signal } : {}),
        stdout,
        stderr: timedOut
          ? `${stderr}\nCommand timed out after ${options.timeoutMs} ms`.trim()
          : stderr,
      });
    });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    if (options.timeoutMs && options.timeoutMs > 0)
      deadline = setTimeout(() => {
        timedOut = true;
        abort();
      }, options.timeoutMs);
  });
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function readJson(file: string): Record<string, unknown> {
  return readJsonObject(file);
}
export function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.rl-${randomUUID()}`);
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
export const writeJson = (file: string, data: unknown): void =>
  atomicWrite(file, JSON.stringify(data, null, 2) + "\n");
export function writableDirectory(directory: string): boolean {
  try {
    fs.accessSync(directory, fs.constants.W_OK);
    return true;
  } catch (error) {
    if (isReadOnlyError(error)) return false;
    throw error;
  }
}

export function isReadOnlyError(error: unknown): boolean {
  return ["EPERM", "EACCES", "EROFS"].includes(
    (error as NodeJS.ErrnoException)?.code ?? "",
  );
}

export async function locked<T>(
  directory: string,
  name: string,
  action: () => T | Promise<T>,
): Promise<T> {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Only contention can clear while we wait. Surface filesystem denials immediately.
  let release;
  for (let attempt = 0; ; attempt++) {
    try {
      release = await lockfile.lock(directory, {
        realpath: false,
        lockfilePath: path.join(directory, name),
        stale: 120000,
      });
      break;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ELOCKED" ||
        attempt >= 1200
      )
        throw error;
      await delay(25);
    }
  }
  try {
    return await action();
  } finally {
    await release();
  }
}
export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value)
    ? value
    : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}
export const OPENCODE_SESSION_ID_REGEX = /^ses_[A-Za-z0-9_-]{4,128}$/;
export function sessionId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value)
  )
    throw new Error(
      "Expected the agent's full session UUID, not a name or prefix",
    );
  return value.toLowerCase();
}
export function openCodeSessionId(value: unknown): string {
  if (typeof value === "string" && OPENCODE_SESSION_ID_REGEX.test(value)) {
    return value;
  }
  try {
    return sessionId(value);
  } catch {
    throw new Error(
      "Expected the OpenCode session ID (ses_...) or full session UUID, not a name or prefix",
    );
  }
}
export function agentSessionId(agent: string, value: unknown): string {
  return agent === "opencode" ? openCodeSessionId(value) : sessionId(value);
}
// Normalize timezone offsets while retaining Python's microsecond timestamp precision.
export function timestamp(value: string): bigint {
  if (
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new Error("Invalid timestamp");
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
  return (
    BigInt(Date.parse(value)) * 1000000n +
    BigInt(fraction.slice(3, 9).padEnd(6, "0"))
  );
}
export function args(
  argv: string[],
  strings: string[],
  booleans: string[] = [],
  short: Record<string, string> = {},
) {
  const options: Record<
    string,
    { type: "string" | "boolean"; short?: string }
  > = {};
  for (const name of strings)
    options[name] = {
      type: "string",
      ...(short[name] ? { short: short[name] } : {}),
    };
  for (const name of booleans)
    options[name] = {
      type: "boolean",
      ...(short[name] ? { short: short[name] } : {}),
    };
  return parseArgs({
    args: argv,
    options,
    allowPositionals: true,
    strict: true,
  });
}
export function required(values: Record<string, unknown>, key: string): string {
  const value = values[key];
  if (typeof value !== "string" || !value) {
    throw new UsageError(`Missing --${key}`);
  }
  return value;
}

export function arity(values: string[], min: number, max = min): void {
  if (values.length < min || values.length > max) {
    throw new UsageError("Invalid command arguments; run rl --help");
  }
}
export async function pooled<T, R>(
  items: T[],
  limit: number,
  action: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await action(items[index]);
      }
    }),
  );
  return results;
}
export const isSymlink = (file: string): boolean => {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};
