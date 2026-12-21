import { attempt } from "../dashboard/attempt.js";
import { AGENTS } from "../agents.js";
import { currentHarness } from "../agent-registry.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { args, locked, message, readJson, writeJson } from "../common.js";
import { Store } from "../store.js";
import {
  RelativeWorkspaceFileSchema,
  toCleanJsonSchema,
} from "../schemas/common.js";
import { sanitizeTerminalText } from "../tui/ansi.js";
import { AssignmentExpired, sniperTurn } from "./sniper-agent.js";
import { draftWorkspace, workloadLines } from "./sniper-diff.js";

const positiveSeconds = z.number().int().positive().max(2147483);
const text = z.string().trim().min(1);
const finding = z.strictObject({
  confidence: z.number().min(0).max(1),
  claim: text,
  evidence: text,
});
const deadlines = z.array(
  z.strictObject({
    role: z.enum([
      "specialist",
      "product-owner",
      "regression",
      "quality",
      "minimality",
    ]),
    seconds: positiveSeconds,
  }),
);
const reportFields = {
  summary: text,
  extensionSeconds: positiveSeconds.nullable(),
  specialistQuestion: text.nullable(),
};
const report = z.strictObject({ ...reportFields, result: z.unknown() });
const assignment = z.strictObject({
  instructions: text.describe(
    "Identify the affected symbol, its current behavior, the required change, and behavior to preserve.",
  ),
  acceptanceCheck: text.describe(
    "Give a focused check with an observable expected result.",
  ),
  files: z.array(RelativeWorkspaceFileSchema).min(1),
  seconds: positiveSeconds.nullable(),
});
type Assignment = z.infer<typeof assignment>;
const plan = z.strictObject({
  action: z.enum(["write", "review", "accept"]),
  rationale: text,
  assignments: z.array(assignment),
  deadlines,
});
const verdict = z.strictObject({ approved: z.boolean(), reasons: text });
const reviewers = {
  regression:
    "Aggressively find unintended behavior changes against the initial tree. Trace callers and existing tests.",
  quality:
    "Aggressively check correctness, readability and maintainability. Demand concrete, reproducible evidence.",
  minimality:
    "Aggressively challenge every unnecessary addition. Check shared libraries, duplication and simpler implementations.",
};
const specialist =
  "Read broadly across callers, dependencies and affected behavior. Verify every claim against the checkout. Give a confidence from 0 to 1 and file/symbol evidence for each claim. Omit unverified claims and explicitly identify unknowns.";
const owner =
  "Act as a persistent product owner. Infer intent, customer-visible behavior, blast radius and measurable acceptance criteria. Push for missing requirements. Explain justified compromises.";
const coordinator =
  "You are the orchestrator. Own the ticket, gather requirements and negotiate tradeoffs. Delegate code investigation to the specialist. Set exact writer instructions and file ownership. Maximize parallel progress: include every ready, independent file assignment in each write plan; defer work that depends on another result. Use the default writer allowance for routine changes and give larger assignments more time. Shorten any delegated deadline only when observed timings for comparable work support it. Account for reading the files, composing the patch and checking it. After a timeout, use the last report to narrow the assignment or increase its allowance. Accept only when satisfied with the reviewed result.";
const leaseDecision = z.strictObject({
  seconds: z.number().int().min(0).max(2147483),
  rationale: text,
});
const asTime = (seconds: number) =>
  new Date(Date.now() + seconds * 1000).toISOString();

// Wait for the complete batch, even when one agent fails. No assignment
// can still be using the previous tree when the next batch begins.
async function collective<T>(tasks: Promise<T>[]) {
  const results = await Promise.allSettled(tasks);
  return results.map((item) => {
    if (item.status === "rejected") throw item.reason;
    return item.value;
  });
}

export async function sniperflow(store: Store, argv: string[]) {
  const { values, positionals } = args(
    argv,
    [
      "baseline",
      "provider",
      "lines",
      "seconds",
      "agent-seconds",
      "writer-seconds",
      "extend",
    ],
    ["status", "resume"],
  );
  const [record, data] = store.current();
  const home = path.join(path.dirname(record), "sniperflow");
  const latest = path.join(home, "latest.json");
  const control = path.join(home, "control");
  const lineBudget = z.number().int().nonnegative().safe();
  const requestedLimit =
    values.lines === undefined
      ? undefined
      : lineBudget.parse(Number(values.lines));
  if (
    values.extend !== undefined ||
    values.status ||
    (!values.resume && !positionals.length && requestedLimit !== undefined)
  ) {
    if (
      values.resume ||
      values.baseline !== undefined ||
      positionals.length ||
      values.provider !== undefined ||
      values.seconds !== undefined ||
      values["agent-seconds"] !== undefined ||
      values["writer-seconds"] !== undefined ||
      (values.status &&
        (values.extend !== undefined || requestedLimit !== undefined))
    )
      throw new Error("Choose one sniperflow operation");
    return locked(control, ".control.lock", () => {
      if (!fs.existsSync(latest))
        throw new Error("No sniperflow run in this workspace");
      const state = readJson(latest);
      if (values.extend !== undefined || requestedLimit !== undefined) {
        const deadline = Date.parse(String(state.deadline));
        if (state.status !== "running" || deadline <= Date.now())
          throw new Error("No live sniperflow to update");
        if (values.extend !== undefined) {
          const extra = positiveSeconds.parse(Number(values.extend));
          state.deadline = new Date(deadline + extra * 1000).toISOString();
        }
        if (requestedLimit !== undefined) state.limit = requestedLimit;
        writeJson(latest, state);
      }
      console.log(JSON.stringify(state, null, 2));
      return 0;
    });
  }
  const resume = Boolean(values.resume);
  if (
    resume
      ? positionals.length > 1
      : positionals.length !== 1 ||
        !positionals[0].trim() ||
        values.baseline !== undefined
  )
    throw new Error("Expected a ticket objective, or --resume [run UUID]");
  return locked(home, ".run.lock", async () => {
    const previous = fs.existsSync(latest) ? readJson(latest) : undefined;
    const id = resume
      ? z.uuid().parse(positionals[0] ?? previous?.id)
      : randomUUID();
    const directory = path.join(home, id);
    const runFile = path.join(directory, "run.json");
    const saved = resume
      ? previous?.id === id
        ? previous
        : fs.existsSync(runFile)
          ? readJson(runFile)
          : undefined
      : undefined;
    if (resume && (!saved || saved.status === "accepted"))
      throw new Error(
        "No unfinished Sniperflow run with that ID in this workspace",
      );
    const provider = z
      .enum(AGENTS)
      .parse(values.provider ?? saved?.provider ?? currentHarness() ?? "codex");
    const objective = text.parse(saved?.objective ?? positionals[0]);
    const seconds = positiveSeconds.parse(
      Number(values.seconds ?? saved?.runSeconds ?? 10800),
    );
    const lease = positiveSeconds.parse(
      Number(values["agent-seconds"] ?? saved?.agentSeconds ?? 600),
    );
    const writerLease = positiveSeconds.parse(
      Number(
        values["writer-seconds"] ??
          values["agent-seconds"] ??
          saved?.writerSeconds ??
          900,
      ),
    );
    const limit = lineBudget.parse(requestedLimit ?? saved?.limit ?? 500);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const draft = draftWorkspace(
      data.worktree,
      directory,
      resume,
      values.baseline as string | undefined,
    );
    const journal = path.join(directory, "events.jsonl");
    const log = (role: string, summary: string, details?: unknown) => {
      fs.appendFileSync(
        journal,
        JSON.stringify({
          at: new Date().toISOString(),
          role,
          summary,
          details,
        }) + "\n",
        { mode: 0o600 },
      );
      console.error(sanitizeTerminalText(role + ": " + summary));
    };
    const saveRun = (state: Record<string, unknown>) => {
      const prior = fs.existsSync(latest) ? readJson(latest) : undefined;
      if (prior && prior.id !== id) {
        const priorDirectory = path.join(home, z.uuid().parse(prior.id));
        if (fs.existsSync(priorDirectory))
          writeJson(path.join(priorDirectory, "run.json"), prior);
      }
      writeJson(runFile, state);
      writeJson(latest, state);
    };
    await locked(control, ".control.lock", () =>
      saveRun({
        id,
        objective,
        provider,
        limit,
        runSeconds: seconds,
        deadline: asTime(seconds),
        agentSeconds: lease,
        writerSeconds: writerLease,
        startedAt: saved?.startedAt ?? new Date().toISOString(),
        status: "running",
        directory,
      }),
    );
    log(
      "supervisor",
      "Run " +
        id +
        (resume
          ? " resumed; draft and reports: "
          : " started; draft and reports: ") +
        directory,
    );
    const abort = new AbortController();
    const cancel = () => abort.abort(new Error("Sniperflow interrupted"));
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    const check = () => {
      const state = readJson(latest);
      if (Date.parse(String(state.deadline)) <= Date.now())
        abort.abort(new Error("Sniperflow reached its overall deadline"));
      abort.signal.throwIfAborted();
      return lineBudget.parse(state.limit);
    };
    const timer = setInterval(() => {
      try {
        check();
      } catch (error) {
        abort.abort(error);
      }
    }, 200);
    const finish = (status: string, summary: string) =>
      saveRun({
        ...readJson(latest),
        status,
        summary,
        endedAt: new Date().toISOString(),
      });
    try {
      check();

      const context = {
        objective,
        baselineTree: draft.base,
        defaultAgentSeconds: lease,
        defaultWriterSeconds: writerLease,
      };
      const checkpointFile = path.join(directory, "checkpoint.json");
      const briefSchema = z.strictObject({ brief: text, deadlines });
      const checkpointSchema = z.object({
        brief: briefSchema.optional(),
        requirements: text.optional(),
        facts: z.array(finding).optional(),
        lastDecision: z.string().default(""),
        lastReview: z.unknown().optional(),
        writerReports: z.array(z.unknown()).default([]),
        acceptedTree: z.string().default(""),
        budgets: z.record(z.string(), positiveSeconds).default({}),
        pending: plan.optional(),
        reviews: z.record(z.string(), verdict).default({}),
        tree: z.string().optional(),
      });
      const cp = checkpointSchema.parse(
        resume && fs.existsSync(checkpointFile) ? readJson(checkpointFile) : {},
      );
      let {
        requirements,
        facts,
        lastDecision,
        lastReview,
        writerReports,
        acceptedTree,
      } = cp;
      const roleBudgets = new Map(Object.entries(cp.budgets));
      const persist = () =>
        writeJson(checkpointFile, {
          ...cp,
          requirements,
          facts,
          lastDecision,
          lastReview,
          writerReports,
          acceptedTree,
          budgets: Object.fromEntries(roleBudgets),
        });
      if (resume && cp.tree !== draft.tree()) {
        // Git may have completed a merge immediately before process loss, or this may be an imported legacy draft.
        cp.pending = undefined;
        cp.reviews = {};
        acceptedTree = "";
        lastReview = {
          blocker:
            "Reconcile the saved draft against the objective. Inspect the existing diff before assigning any remaining work.",
        };
      }
      let resumedPlan = cp.pending;
      let phase = "discovery";
      let coordinatorQueue: Promise<unknown> = Promise.resolve();

      async function turn<T extends z.ZodType>(
        role: string,
        task: string,
        schema: T,
        budget = roleBudgets.get(role) ?? lease,
        arbitration = false,
        cwd = draft.cwd,
        writerTask?: string,
      ): Promise<z.output<T>> {
        let followup = "";
        const orchestrating = role === "orchestrator";
        const canConsult = role !== "specialist" && !arbitration;
        const consultationInstruction = canConsult
          ? "For a specialist consultation supply specialistQuestion."
          : "Resolve this assignment directly. Return null for specialistQuestion and state any uncertainty in your summary.";
        let remaining = orchestrating ? null : budget;

        const response = z.strictObject({
          ...reportFields,
          specialistQuestion: canConsult
            ? reportFields.specialistQuestion
            : z.null(),
          extensionSeconds: orchestrating
            ? z.null()
            : reportFields.extensionSeconds,
          result: schema.nullable(),
        });
        for (;;) {
          const currentLimit = check();
          const request = JSON.stringify({
            context: { ...context, netLogicLineLimit: currentLimit },
            requirements,
            facts,
            lastDecision,
            lastReview,
            writerReports,
            task,
            followup,
            seconds: remaining,
          });
          const prompt =
            request +
            (orchestrating
              ? "\nYou have the duration of the workflow to coordinate. Choose deadlines for your agents. Return null for extensionSeconds."
              : "\nReturn a final summary before your deadline. To request more time return your progress, justification and extensionSeconds.") +
            ` ${consultationInstruction} Return the required result when finished. Use null for unused fields.`;
          const invoke = async () => {
            check();
            log(
              role,
              orchestrating
                ? "Coordinating"
                : "Assigned " + remaining + " seconds",
              task,
            );
            const observation = attempt(directory, {
              role,
              harness: provider,
              phase,
              parent: role === "orchestrator" ? undefined : "orchestrator",
              worktree: cwd,
              task:
                writerTask ??
                (arbitration ? "Decide a delegated deadline" : undefined),
            });
            observation.update("running", "Supervisor started assignment");
            try {
              const value = await sniperTurn(
                cwd,
                role,
                prompt,
                toCleanJsonSchema(response),
                remaining,
                abort.signal,
                provider,
                id,
                observation,
              );
              return { answer: report.parse(value), observation };
            } catch (error) {
              observation.end(
                abort.signal.aborted ? "cancelled" : "failed",
                error instanceof AssignmentExpired
                  ? "Assignment deadline expired"
                  : "Assignment interrupted or failed",
              );
              throw error;
            }
          };
          const start = Date.now();
          const pending =
            role === "orchestrator" ? coordinatorQueue.then(invoke) : invoke();
          if (role === "orchestrator")
            coordinatorQueue = pending.catch(() => {});
          let completed: Awaited<ReturnType<typeof invoke>>;
          try {
            completed = await pending;
          } catch (error) {
            if (
              !(error instanceof AssignmentExpired) ||
              orchestrating ||
              role.startsWith("writer-")
            )
              throw error;
            check();
            log("supervisor", error.message);
            const decision = await turn(
              "orchestrator",
              coordinator +
                " Decide this extension after cutoff. The assignment must restart. Set a justified retry allowance or return zero to stop. " +
                JSON.stringify({
                  role,
                  task,
                  previousSeconds: remaining,
                  lastReport: error.message,
                  followup,
                }),
              leaseDecision,
              undefined,
              true,
            );
            if (!decision.seconds)
              throw new Error(role + " retry denied: " + decision.rationale);
            remaining = decision.seconds;
            followup += `\nLast report: ${error.message}\nRetry instructions: ${decision.rationale}`;
            continue;
          }
          if (remaining !== null) remaining -= (Date.now() - start) / 1000;
          const { answer, observation } = completed;
          const verdict = z
            .object({ approved: z.boolean() })
            .safeParse(answer.result);
          let state = "finished";
          try {
            log(role, answer.summary, answer.result);
            if (answer.extensionSeconds !== null) {
              if (orchestrating)
                throw new Error(
                  "Only delegated agents can request an assignment extension",
                );
              observation.wait(
                "Orchestrator decision on " +
                  answer.extensionSeconds +
                  " additional seconds",
              );
              const decision = await turn(
                "orchestrator",
                coordinator +
                  " Decide this extension. Zero denies. " +
                  JSON.stringify({
                    role,
                    task,
                    progress: answer.summary,
                    requested: answer.extensionSeconds,
                  }),
                leaseDecision,
                undefined,
                true,
              );
              if (!decision.seconds)
                throw new Error(
                  role + " extension denied: " + decision.rationale,
                );
              remaining = decision.seconds;
              followup = "Extension granted. Continue from: " + answer.summary;
            } else if (answer.specialistQuestion !== null) {
              if (remaining !== null && remaining <= 0)
                throw new AssignmentExpired(role + " exhausted its assignment");
              if (!canConsult) {
                followup = JSON.stringify({
                  progress: answer.summary,
                  unansweredQuestion: answer.specialistQuestion,
                  instruction: consultationInstruction,
                });
                continue;
              }
              observation.wait(answer.specialistQuestion);
              const advice = await turn(
                "specialist",
                specialist + " Answer: " + answer.specialistQuestion,
                z.array(finding),
              );
              followup = JSON.stringify({
                progress: answer.summary,
                question: answer.specialistQuestion,
                advice,
              });
            } else {
              if (answer.result === null)
                throw new Error(
                  role + " returned no result: " + answer.summary,
                );
              return schema.parse(answer.result);
            }
          } catch (error) {
            state = abort.signal.aborted ? "cancelled" : "failed";
            throw error;
          } finally {
            observation.end(
              state,
              state === "finished"
                ? answer.summary
                : "Assignment could not complete",
              verdict.success
                ? verdict.data.approved
                  ? "approved"
                  : "needs changes"
                : undefined,
            );
          }
        }
      }

      async function retryExpired<T>(work: () => Promise<T>) {
        for (;;) {
          check();
          try {
            return await work();
          } catch (error) {
            if (!(error instanceof AssignmentExpired)) throw error;
            log("supervisor", error.message);
            lastReview = { interruptedAssignment: error.message };
          }
        }
      }
      const brief =
        cp.brief ??
        (await retryExpired(() =>
          turn(
            "orchestrator",
            coordinator +
              " Frame the objective and gather initial questions for product and engineering. Set role deadlines in seconds, or use an empty list for defaults.",
            briefSchema,
          ),
        ));
      if (!cp.brief) {
        cp.brief = brief;
        for (const entry of brief.deadlines)
          roleBudgets.set(entry.role, entry.seconds);
        persist();
      }
      await collective([
        (async () => {
          if (facts !== undefined) return;
          facts = await retryExpired(() =>
            turn(
              "specialist",
              specialist + " Investigate the ticket. " + brief.brief,
              z.array(finding),
            ),
          );
          persist();
        })(),
        (async () => {
          if (requirements !== undefined) return;
          requirements = await retryExpired(() =>
            turn(
              "product-owner",
              owner + " Define completion. " + brief.brief,
              text,
            ),
          );
          persist();
        })(),
      ]);

      for (;;) {
        check();
        const tree = draft.tree();
        const netLogicLines = workloadLines(draft.cwd, draft.base, tree);
        const restoringPlan = resumedPlan !== undefined;
        const next =
          resumedPlan ??
          (await retryExpired(() =>
            turn(
              "orchestrator",
              coordinator +
                " Choose write, review, or accept. Give each writer exact relative file paths, verified symbols or search anchors from the specialist, the intended before/after behavior, and a focused acceptance check. Set seconds to null to use defaultWriterSeconds; choose a different deadline when the work warrants it. Overlapping assignments wait. Review again to argue a finding with new evidence. " +
                JSON.stringify({
                  tree,
                  netLogicLines,
                  allApproved: acceptedTree === tree,
                }),
              plan,
            ),
          ));
        if (!restoringPlan) cp.reviews = {};
        resumedPlan = undefined;
        cp.pending = { ...next, assignments: [...next.assignments] };
        cp.tree = tree;
        for (const entry of next.deadlines)
          roleBudgets.set(entry.role, entry.seconds);
        lastDecision = next.rationale;
        persist();
        if (next.action === "accept") {
          const outcome = await locked(control, ".control.lock", () => {
            const limit = check();
            if (netLogicLines > limit) {
              lastReview = {
                blocker:
                  "Reduce the draft to the configured logic line budget before acceptance.",
              };
              log(
                "supervisor",
                "Acceptance blocked: " +
                  netLogicLines +
                  " net logic lines exceed " +
                  limit,
              );
              return "revise";
            }
            if (acceptedTree !== tree) return "review";
            draft.deliver(check);
            finish("accepted", next.rationale);
            console.log(
              "Sniperflow accepted · " +
                netLogicLines +
                "/" +
                limit +
                " net logic lines",
            );
            return "accepted";
          });
          if (outcome === "accepted") return 0;
          if (outcome === "revise") continue;
        }
        try {
          if (next.action === "write") {
            phase = lastReview ? "revision" : "implementation";
            if (!next.assignments.length && !restoringPlan)
              throw new Error(
                "Write decision requires at least one assignment",
              );
            acceptedTree = "";
            if (!restoringPlan) writerReports = [];
            const pending = [...next.assignments];
            const active = new Map<
              number,
              { job: Assignment; done: Promise<void> }
            >();
            let failed = false;
            async function write(job: Assignment, slot: number) {
              let checkout: ReturnType<typeof draft.writerCheckout> | undefined;
              try {
                checkout = draft.writerCheckout(slot);
                const result = await turn(
                  "writer-" + slot,
                  "Read the assigned files and use the specialist evidence in facts. Implement the requested behavior within those files. Use your private checkout. Either edit the assigned files there and return an empty patch, or return a git-compatible unified diff. If you do both they must match. Report the acceptance check you performed or what remains for review. " +
                    JSON.stringify(job),
                  z.strictObject({ patch: z.string(), summary: text }),
                  job.seconds ?? writerLease,
                  false,
                  checkout.cwd,
                  job.instructions.slice(0, 512),
                );
                check();
                const before = draft.tree();
                draft.applyWriter(checkout.patch(result.patch), job.files);
                writerReports.push({
                  assignment: job,
                  summary: result.summary,
                  from: before,
                  to: draft.tree(),
                });
                cp.pending!.assignments = cp.pending!.assignments.filter(
                  (item) => item !== job,
                );
                cp.tree = draft.tree();
                persist();
                fs.rmSync(checkout.cwd, { recursive: true, force: true });
              } catch (error) {
                failed = true;
                writerReports.push({
                  assignment: job,
                  error: message(error),
                  checkout: checkout?.cwd,
                });
                persist();
                log("writer-" + slot, message(error), {
                  checkout: checkout?.cwd,
                });
              } finally {
                active.delete(slot);
              }
            }
            while ((!failed && pending.length) || active.size) {
              const claimed = new Set(
                [...active.values()].flatMap(({ job }) => job.files),
              );
              for (
                let i = 0;
                !failed && i < pending.length && active.size < 3;
              ) {
                const job = pending[i];
                const overlaps = job.files.some((file) =>
                  [...claimed].some(
                    (other) =>
                      file === other ||
                      file.startsWith(other + "/") ||
                      other.startsWith(file + "/"),
                  ),
                );
                // Reserve blocked jobs' paths too, preserving ordering for overlapping work.
                for (const file of job.files) claimed.add(file);
                if (overlaps) {
                  i++;
                  continue;
                }
                pending.splice(i, 1);
                const slot = [1, 2, 3].find((id) => !active.has(id))!;
                active.set(slot, {
                  job,
                  done: Promise.resolve().then(() => write(job, slot)),
                });
              }
              if (active.size)
                await Promise.race(
                  [...active.values()].map(({ done }) => done),
                );
            }
            if (failed)
              throw new Error(
                "A writer assignment did not finish. Inspect writerReports and replan unfinished work against the current draft.",
              );
          }
          check();
          phase = "review";
          const candidate = draft.tree();
          const scope =
            " Inspect git diff " +
            draft.base +
            " " +
            candidate +
            " and each writer's from/to diff. Consider the orchestrator's rationale and counterarguments. Return your verdict with specific evidence.";
          const reviews = await collective(
            Object.entries({ ...reviewers, "product-owner": owner }).map(
              async ([role, instructions]) => {
                if (!cp.reviews[role]) {
                  cp.reviews[role] = await turn(
                    role,
                    instructions + scope,
                    verdict,
                  );
                  persist();
                }
                return cp.reviews[role];
              },
            ),
          );
          lastReview = { ...cp.reviews };
          acceptedTree = reviews.every((r) => r.approved) ? candidate : "";
          cp.pending = undefined;
          persist();
        } catch (error) {
          check();
          acceptedTree = "";
          lastReview = { blocker: message(error) };
          persist();
          log("supervisor", message(error));
        }
      }
    } catch (error) {
      await locked(control, ".control.lock", () =>
        finish(abort.signal.aborted ? "stopped" : "failed", message(error)),
      );
      console.error(
        "Resume this run with: rl workflow sniperflow --resume " + id,
      );
      throw error;
    } finally {
      clearInterval(timer);
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
      abort.abort();
    }
  });
}
