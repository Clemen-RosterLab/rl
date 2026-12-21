import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite, canonical } from "./common.js";
import type { Instance } from "./store.js";

export type NoteKind = "context" | "progress";
export type JournalKind = `journal-${string}`;

function queueDirectory(data: Instance): string {
  const dir = path.join(data.worktree, ".rl-pending-notes");
  if (canonical(dir) !== dir)
    throw new Error("Invalid workspace notes directory");
  return dir;
}

export function appendEntry(
  previous: string,
  heading: string,
  text: string,
): string {
  return `${previous.trimEnd()}\n\n### Update ${heading}\n\n${text.trimEnd()}\n`;
}

export function queueAppend(
  data: Instance,
  kind: NoteKind | JournalKind,
  text: string,
  id: string = randomUUID(),
): void {
  const dir = queueDirectory(data);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  try {
    fs.writeFileSync(path.join(dir, ".gitignore"), "*\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const name = [data.key, kind, Date.now(), id].join(".");
  atomicWrite(path.join(dir, name), text);
}

export function pendingNotes(data: Instance, kind: NoteKind | JournalKind) {
  const dir = queueDirectory(data);
  const prefix = data.key + "." + kind + ".";
  if (!fs.existsSync(dir)) return [];
  const pending = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d{13})\.([a-f0-9-]{36})$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const file = path.join(dir, name);
    try {
      const fd = fs.openSync(
        file,
        fs.constants.O_RDONLY |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK,
      );
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1)
          throw new Error("Invalid pending workspace note");
        pending.push({
          file,
          at: new Date(Number(match[1])).toISOString(),
          id: match[2],
          text: fs.readFileSync(fd, "utf8"),
        });
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return pending;
}

/** Only flush while holding the shared store lock. The marker makes replay after a crash idempotent. */
export function workspaceNote(
  file: string,
  data: Instance,
  kind: NoteKind,
  flush = false,
): string {
  const pending = pendingNotes(data, kind);
  const target = path.join(path.dirname(file), kind + ".md");
  const original = fs.readFileSync(target, "utf8");
  let content = original;
  for (const note of pending) {
    const marker = `<!-- rl-note:${note.id} -->`;
    if (!content.includes(marker))
      content = appendEntry(content, `${note.at} ${marker}`, note.text);
  }
  if (flush) {
    if (content !== original) atomicWrite(target, content);
    for (const note of pending) fs.unlinkSync(note.file);
  }
  return content;
}

export function noteExcerpt(
  file: string,
  data: Instance,
  kind: NoteKind,
  limit: number,
): string {
  if (!fs.existsSync(path.join(path.dirname(file), kind + ".md"))) return "";
  return workspaceNote(file, data, kind).slice(0, limit);
}
