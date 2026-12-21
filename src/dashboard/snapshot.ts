import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import type { Instance } from "../store.js";
import type { WorkflowRun } from "../agent-runner.js";
import type { Group, Observation } from "./model.js";

// Never traverse worktrees, transcripts, or symlinked directories in the store.
function dirs(root: string) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}
function read<T>(file: string): T | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (
      (e as NodeJS.ErrnoException).code === "ENOENT" ||
      e instanceof SyntaxError
    )
      return;
    throw e;
  }
}
const short = (s?: string) =>
  s
    ?.replace(
      /(bearer\s+|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    .replace(/(?:sk-|gh[pousr]_)[A-Za-z0-9_-]{16,}/g, "[redacted]")
    .slice(0, 512);
const label = z.string().transform((s) => short(s)!);
const optional = label.optional();
const observationSchema = z.object({
  id: z.uuid(),
  attemptId: z.uuid(),
  agentId: optional,
  role: label,
  state: label,
  phase: optional,
  parent: optional,
  sessionId: optional,
  harness: optional,
  model: optional,
  task: optional,
  worktree: optional,
  question: optional,
  result: optional,
  review: optional,
  startedAt: optional,
  endedAt: optional,
  observedAt: label,
  activityAt: optional,
  history: z.array(z.object({ at: label, text: label })).max(8),
});
const active = (state: string) =>
  ["running", "starting", "waiting for input"].includes(state);
const terminal = (s: string) => ["finished", "failed", "cancelled"].includes(s);
const normalDir = (p: string) =>
  fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory();
function attempts(dir: string, since: number, now: number) {
  const folder = path.join(dir, "observations");
  if (!normalDir(folder)) return [];
  const rows: Observation[] = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[\da-f-]{36}\.json$/.test(entry.name)) continue;
    const parsed = observationSchema.safeParse(
      read(path.join(folder, entry.name)),
    );
    if (!parsed.success) continue;
    const r: Observation = parsed.data;
    const stamp = Date.parse(parsed.data.observedAt);
    // An active assignment needs a supervisor observation in this service epoch.
    if (active(r.state) && (stamp < since || now - stamp > 30000)) {
      r.lastReportedState = r.state;
      r.state = "unknown";
    }
    rows.push({ ...r, history: r.history.slice(-8) });
  }
  return rows;
}
function vaultRef(dir: string, id: string) {
  if (!id || /[\\/:\x00-\x1f]/.test(id) || id === "." || id === "..") return;
  return dir + "/" + id + (dir === "Tasks" ? ".md" : "/summary.md");
}
export function dashboardGroups(root: string, since: number, now = Date.now()) {
  const groups: Group[] = [];
  let truncated = false;
  function add(g: Group) {
    g.agents.sort(
      (a, b) =>
        Number(active(b.state)) - Number(active(a.state)) ||
        (b.observedAt ?? "").localeCompare(a.observedAt ?? ""),
    );
    if (g.agents.length > 64) truncated = true;
    g.agents = g.agents.slice(0, 64);
    for (const a of g.agents)
      if (a.observedAt && a.observedAt > g.updatedAt)
        g.updatedAt = a.observedAt;
    groups.push(g);
  }
  for (const repo of dirs(root).filter((r) => /^[a-f0-9]{24}$/.test(r))) {
    for (const key of dirs(path.join(root, repo))) {
      const dir = path.join(root, repo, key);
      const i = read<Instance>(path.join(dir, "instance.json"));
      if (!i || i.key !== key || !i.sessions) continue;
      const base = {
        workspaceId: key,
        title: i.id,
        repository: i.repository,
        branch: i.branch,
        worktree: i.worktree,
        note: vaultRef("Tasks", i.id),
      };
      const sessions = attempts(dir, since, now);
      for (const [harness, items] of Object.entries(i.activity ?? {}))
        for (const a of items) {
          let row = a.childId
            ? undefined
            : sessions.find((s) => s.attemptId && s.attemptId === a.attemptId);
          const state = a.pendingPermission
            ? "waiting for input"
            : a.lastEvent === "StopFailure"
              ? "failed"
              : a.lastEvent === "SubagentStop" || a.state === "ended"
                ? "finished"
                : a.state === "working"
                  ? "running"
                  : "idle";
          if (!row) {
            row = {
              id: [harness, a.sessionId, a.childId ?? ""].join("/"),
              role: a.childId ? "child" : "session",
              state,
              history: [],
              observedAt: a.observedAt,
            };
            if (
              !terminal(state) &&
              (Date.parse(a.observedAt) < since ||
                now - Date.parse(a.observedAt) > 1800000)
            ) {
              row.lastReportedState = row.state;
              row.state = "unknown";
            }
            sessions.push(row);
          } else {
            if (active(row.state)) row.state = state;
          }
          row.agentId = a.childId ?? a.sessionId;
          row.sessionId = a.sessionId;
          row.harness = harness;
          if (a.childId && a.childId !== a.sessionId) row.parent = a.sessionId;
          if (a.pendingPermission && !terminal(row.state))
            row.question = "Harness requested permission";
          row.history.push({ text: a.lastEvent, at: a.observedAt });
          row.history.sort((first, second) =>
            first.at.localeCompare(second.at),
          );
          row.history = row.history.slice(-8);
          row.activityAt = row.history.at(-1)?.at;
        }
      for (const [harness, items] of Object.entries(i.sessions))
        for (const saved of items ?? []) {
          if (
            !sessions.some(
              (a) => a.sessionId === saved.id && a.harness === harness,
            )
          )
            sessions.push({
              id: harness + "/" + saved.id,
              sessionId: saved.id,
              harness,
              role: "session",
              state: "unknown",
              startedAt: saved.createdAt,
              observedAt: saved.lastUsedAt,
              history: [],
            });
        }
      if (sessions.length)
        add({
          ...base,
          id: key,
          workflow: "sessions",
          updatedAt: i.updatedAt,
          agents: sessions,
        });
      for (const kind of ["sniperflow", "workflow-runs"]) {
        const parent = path.join(dir, kind);
        if (!normalDir(parent)) continue;
        for (const id of dirs(parent).filter((id) =>
          /^[\da-f-]{36}$/.test(id),
        )) {
          const runDir = path.join(parent, id);
          const report = vaultRef("Runs", id);
          if (kind === "sniperflow") {
            type SniperRun = {
              id: string;
              objective: string;
              status: string;
              startedAt?: string;
              endedAt?: string;
            };
            const r =
              read<SniperRun>(path.join(runDir, "run.json")) ??
              read<SniperRun>(path.join(parent, "latest.json"));
            if (r?.id !== id) continue;
            const agents = attempts(runDir, since, now);
            // Pre-instrumentation runs may still have structured review checkpoints.
            const checkpoint = read<{
              reviews?: Record<string, { approved: boolean; reasons: string }>;
            }>(path.join(runDir, "checkpoint.json"));
            for (const [role, v] of Object.entries(checkpoint?.reviews ?? {})) {
              if (
                !v ||
                typeof v.approved !== "boolean" ||
                agents.some((a) => a.role === role && a.review)
              )
                continue;
              agents.push({
                id: "checkpoint/" + role,
                agentId: role,
                role,
                state: "finished",
                phase: "review",
                parent: "orchestrator",
                review: v.approved ? "approved" : "needs changes",
                result: short(v.reasons),
                history: [],
              });
            }
            add({
              ...base,
              id,
              workflow: kind,
              objective: short(r.objective),
              updatedAt: r.endedAt ?? r.startedAt ?? i.createdAt,
              runState: r.status === "running" ? "recorded open" : r.status,
              outcome: r.status === "accepted" ? "accepted" : "incomplete",
              report,
              agents,
            });
          } else {
            const r = read<WorkflowRun>(path.join(runDir, "run.json"));
            if (r?.id !== id || !Array.isArray(r.stages)) continue;
            const agents = r.stages.map((s): Observation => {
              const t = s.heartbeatAt ?? s.startedAt;
              const q = r.collaboration?.consultations?.find(
                (c) => c.from === s.id && !c.answer,
              );
              let state: string =
                s.status === "pending"
                  ? "queued"
                  : s.status === "completed"
                    ? "finished"
                    : s.status;
              if (!terminal(state) && r.status === "cancelled")
                state = "cancelled";
              if (
                state === "running" &&
                (!t || Date.parse(t) < since || now - Date.parse(t) > 1800000)
              )
                state = "unknown";
              const profile = s.agent ? r.config?.agents?.[s.agent] : undefined;
              return {
                id: s.id,
                agentId: s.id,
                role: s.agent ?? s.id,
                state,
                lastReportedState: state === "unknown" ? s.status : undefined,
                attemptId: s.attempts ? s.id + "/" + s.attempts : undefined,
                phase: s.id,
                sessionId: s.childId,
                parent: r.owner?.sessionId,
                harness:
                  r.owner?.agent ??
                  (profile?.provider === "inherit"
                    ? undefined
                    : profile?.provider),
                startedAt: s.startedAt,
                observedAt: t,
                activityAt: t,
                question: short(q?.question),
                result: s.check
                  ? "Check exited with code " + s.check.exitCode
                  : s.error
                    ? "Stage reported failure"
                    : s.result?.complete
                      ? "Review coverage reported complete"
                      : undefined,
                history: t
                  ? [{ at: t, text: short(s.progress) ?? "Stage started" }]
                  : [],
              };
            });
            add({
              ...base,
              id,
              workflow: r.workflow,
              objective: short(r.prompt),
              runState: r.status === "running" ? "recorded open" : r.status,
              outcome:
                r.evaluation?.verdict === "fix-required"
                  ? "needs changes"
                  : undefined,
              review: r.evaluation?.verdict,
              updatedAt: r.updatedAt,
              report,
              agents,
            });
          }
        }
      }
    }
  }
  groups.sort(
    (a, b) =>
      Number(b.agents.some((x) => active(x.state))) -
        Number(a.agents.some((x) => active(x.state))) ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
  const visible = groups.slice(0, 64);
  // Cap the complete wire payload too, even with unusually verbose summaries.
  let bytes = 0;
  for (const group of visible) {
    const agents = group.agents;
    group.agents = [];
    bytes += Buffer.byteLength(JSON.stringify(group));
    for (const agent of agents) {
      const cost = Buffer.byteLength(JSON.stringify(agent)) + 1;
      if (bytes + cost > 2 * 1024 * 1024) {
        truncated = true;
        break;
      }
      group.agents.push(agent);
      bytes += cost;
    }
  }
  return { groups: visible, truncated: truncated || groups.length > 64 };
}
