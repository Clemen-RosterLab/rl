import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Agent, AgentEvent } from "./agents.js";
import { atomicWrite, canonical, isReadOnlyError, object } from "./common.js";
import type { Instance, Store } from "./store.js";
import {
  pendingNotes,
  queueAppend,
  type JournalKind,
} from "./workspace-notes.js";

const responseLimit = 900;

function summary(text: string): string {
  if (text.length <= responseLimit) return text;
  const prose = text
    .replace(/^```[^\n]*\n[\s\S]*?(?:^```[^\n]*$|(?![\s\S]))/gm, "")
    .trim();
  const sentences = (prose || text)
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const selected = new Map<number, string>();
  let budget = responseLimit;
  const outcomes = sentences.flatMap((line, i) =>
    /\b(fix(?:ed)?|implement(?:ed)?|decided|passed|failed|blocked|remaining|requires?|next|untested|unverified|recommend)\b/i.test(
      line,
    )
      ? [i]
      : [],
  );
  const indices = [0, ...outcomes, sentences.length - 1, ...sentences.keys()];
  for (const i of indices) {
    if (selected.has(i)) continue;
    const sentence = sentences[i];
    if (!sentence) continue;
    if (sentence.length > budget && selected.size) continue;
    const excerpt =
      sentence.length <= budget
        ? sentence
        : sentence.slice(0, Math.min(500, budget) - 1) + "…";
    selected.set(i, excerpt);
    budget -= excerpt.length + 1;
    if (budget <= 0) break;
  }
  return [...selected]
    .sort(([a], [b]) => a - b)
    .map(([, s]) => s)
    .join("\n");
}

function quoted(text: string): string {
  const fence = "`".repeat(
    Array.from(text.matchAll(/`+/g)).reduce(
      (max, m) => Math.max(max, m[0].length + 1),
      3,
    ),
  );
  return fence + "text\n" + text + "\n" + fence;
}

export function journalDirectory(store: Store): string {
  const vault = process.env.RL_OBSIDIAN_VAULT || store.stateDir;
  if (!path.isAbsolute(vault))
    throw new Error("RL_OBSIDIAN_VAULT must be an absolute vault path");
  return path.join(canonical(vault), "RL Sessions");
}

function journalFile(store: Store, data: Instance, name: string): string {
  const file = path.join(journalDirectory(store), data.key, name + ".md");
  if (canonical(file) !== file) throw new Error("Invalid session journal path");
  return file;
}

type Entry = { id: string; at: string; text: string };

function writeEntries(
  store: Store,
  data: Instance,
  name: string,
  entries: Entry[],
) {
  if (!entries.length) return;
  const file = journalFile(store, data, name);
  const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  let note =
    previous ||
    "# " +
      name +
      "\n\nWorkspace: " +
      data.id +
      "\nRepository: " +
      data.repository +
      "\n";
  for (const entry of entries) {
    const marker = "<!-- rl-event:" + entry.id + " -->";
    if (
      name.startsWith("agy-") &&
      entry.text.startsWith("Prompt\n") &&
      note.endsWith(" · " + entry.text + "\n")
    )
      continue;
    if (!note.includes(marker))
      note += "\n" + marker + "\n## " + entry.at + " · " + entry.text + "\n";
  }
  if (previous !== note) atomicWrite(file, note);
}

// Run under the shared store lock. The same event ID survives interrupted delivery.
export function flushJournals(store: Store, data: Instance) {
  const dir = path.join(data.worktree, ".rl-pending-notes");
  if (!fs.existsSync(dir)) return;
  if (canonical(dir) !== dir)
    throw new Error("Invalid workspace notes directory");
  const prefix = data.key + ".journal-";
  const names = new Set(
    fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(prefix))
      .map((n) => n.slice(prefix.length).split(".")[0]),
  );
  for (const name of names) {
    if (!/^(codex|claude|agy|opencode)-[a-zA-Z0-9_-]+$/.test(name)) continue;
    const pending = pendingNotes(data, `journal-${name}`);
    writeEntries(store, data, name, pending);
    for (const entry of pending) fs.unlinkSync(entry.file);
  }
}

// Only accept the current Antigravity session's native transcript at its known location.
function agyTurn(sid: string, payload: Record<string, unknown>) {
  if (typeof payload.transcriptPath !== "string") return;
  const file = payload.transcriptPath.replace(/^~\//, os.homedir() + "/");
  const roots = process.env.RL_AGY_DATA_DIR
    ? [process.env.RL_AGY_DATA_DIR]
    : ["antigravity", "antigravity-cli", "antigravity-ide"].map((d) =>
        path.join(os.homedir(), ".gemini", d),
      );
  if (
    !roots.some(
      (root) =>
        file ===
        path.join(
          root,
          "brain",
          sid,
          ".system_generated/logs/transcript.jsonl",
        ),
    ) ||
    !fs.existsSync(file) ||
    canonical(file) !== file
  )
    return;
  let reply: string | undefined;
  for (const row of recentMessages(file)) {
    if (
      !reply &&
      row.type === "PLANNER_RESPONSE" &&
      row.source === "MODEL" &&
      row.status === "DONE" &&
      typeof row.content === "string" &&
      row.content.trim()
    )
      reply = row.content;
    if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT")
      return { id: row.step_index, reply };
  }
  return { id: undefined, reply };
}

function* recentMessages(file: string) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    const buffer = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
    const start = stat.size - buffer.length;
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8", 0, bytes).split("\n");
    if (start) lines.shift();
    for (const line of lines.reverse()) {
      try {
        const row: unknown = JSON.parse(line);
        if (object(row)) yield row;
      } catch {
        /* A partially written final record may be incomplete. */
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function claudeReply(sid: string, payload: Record<string, unknown>) {
  const file = payload.transcript_path;
  const projects = path.join(
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    "projects",
  );
  if (
    typeof file !== "string" ||
    path.basename(file) !== sid + ".jsonl" ||
    path.dirname(path.dirname(file)) !== projects ||
    !fs.existsSync(file) ||
    canonical(file) !== file
  )
    return;
  for (const row of recentMessages(file)) {
    if (row.sessionId !== sid || !object(row.message)) continue;
    const blocks = row.message.content;
    if (
      row.type === "user" &&
      (typeof blocks === "string" ||
        (Array.isArray(blocks) &&
          blocks.some((b) => object(b) && b.type === "text")))
    )
      return;
    if (row.type === "assistant" && Array.isArray(blocks)) {
      const text = blocks
        .filter(
          (b) => object(b) && b.type === "text" && typeof b.text === "string",
        )
        .map((b) => b.text)
        .join("\n");
      if (text) return text;
    }
  }
}

export function journalEvent(
  store: Store,
  data: Instance,
  agent: Agent,
  event: AgentEvent,
  payload: Record<string, unknown>,
  hasLock: boolean,
) {
  if (event.childId || process.env.RL_WORKFLOW_STEP) return;
  if (
    hasLock &&
    ["session.started", "context.restored", "session.ended"].includes(
      event.type,
    )
  ) {
    try {
      flushJournals(store, data);
    } catch (e) {
      if (!isReadOnlyError(e)) throw e;
    }
  }
  const prompt =
    event.type === "turn.started" ||
    (agent === "opencode" && event.type === "session.started");
  if (
    !prompt &&
    event.type !== "turn.stopped" &&
    event.type !== "turn.failed" &&
    event.type !== "turn.interrupted"
  )
    return;
  const agy = agent === "agy" ? agyTurn(event.sessionId, payload) : undefined;
  const value = prompt
    ? (payload.prompt ?? payload.lastUserInput)
    : (payload.last_assistant_message ??
      agy?.reply ??
      (agent === "claude" ? claudeReply(event.sessionId, payload) : undefined));
  if (prompt && typeof value !== "string") return;
  const content =
    typeof value === "string" && value.length
      ? prompt
        ? value
        : summary(value)
      : event.type === "turn.failed"
        ? "Turn failed."
        : event.type === "turn.interrupted"
          ? "Turn interrupted."
          : "The session hook supplied no response text.";
  const label = prompt ? "Prompt" : "Response";
  const name = agent + "-" + event.sessionId;
  const turn = payload.turn_id ?? payload.message_id ?? agy?.id;
  const id =
    turn === undefined
      ? randomUUID()
      : createHash("sha256")
          .update(JSON.stringify([name, turn, label, content]))
          .digest("hex")
          .slice(0, 36);
  const entry = {
    id,
    at: new Date().toISOString(),
    text:
      label +
      (turn === undefined
        ? ""
        : " · " +
          createHash("sha256").update(String(turn)).digest("hex").slice(0, 8)) +
      "\n\n" +
      quoted(content),
  };
  if (hasLock) {
    try {
      flushJournals(store, data);
      writeEntries(store, data, name, [entry]);
      return;
    } catch (e) {
      if (!isReadOnlyError(e)) throw e;
    }
  }
  queueAppend(data, `journal-${name}` satisfies JournalKind, entry.text, id);
}
