import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeJson } from "../common.js";
import type { Observation } from "./model.js";

export function attempt(
  directory: string,
  fields: Pick<
    Observation,
    "role" | "task" | "worktree" | "parent" | "phase" | "sessionId" | "harness"
  >,
) {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const row: Observation = {
    ...fields,
    id,
    attemptId: id,
    agentId: fields.role === "session" ? (fields.sessionId ?? id) : fields.role,
    state: "starting",
    startedAt,
    history: [],
  };
  const persist = () => {
    row.observedAt = new Date().toISOString();
    try {
      writeJson(path.join(directory, "observations", id + ".json"), row);
    } catch {
      /* Monitoring is best effort, including on read-only and full volumes. */
    }
  };
  const update = (state: string, text: string) => {
    row.state = state;
    row.activityAt = new Date().toISOString();
    row.history.push({ at: row.activityAt, text: text.slice(0, 512) });
    row.history = row.history.slice(-8);
    persist();
  };
  update("starting", "Assignment dispatched");
  const timer = setInterval(persist, 10000).unref();
  return {
    id,
    update,
    wait(question: string) {
      row.question = question.slice(0, 512);
      update("waiting for input", "Awaiting a workflow response");
    },
    session(sessionId: string, model?: string) {
      row.sessionId = sessionId;
      row.model = model;
      update("running", "Harness session opened");
    },
    end(state: string, result: string, review?: string) {
      clearInterval(timer);
      delete row.question;
      row.endedAt = new Date().toISOString();
      row.result = result.slice(0, 512);
      row.review = review;
      update(state, row.result);
    },
  };
}

export async function observeLaunch<
  T extends { code: number; signal?: string },
>(
  file: string,
  harness: string,
  sessionId: string | undefined,
  work: (id: string, started: () => void) => Promise<T>,
) {
  const record = attempt(path.dirname(file), {
    role: "session",
    harness,
    sessionId,
  });
  try {
    const result = await work(record.id, () =>
      record.update("running", "Harness process started"),
    );
    const exitState = result.code === 0 ? "finished" : "failed";
    record.end(
      result.signal ? "cancelled" : exitState,
      "Harness exited with code " + result.code,
    );
    return result;
  } catch (error) {
    record.end("failed", "Harness launch or execution failed");
    throw error;
  }
}
