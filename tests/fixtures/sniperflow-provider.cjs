const fs = require("node:fs"),
  readline = require("node:readline");
let role = "";
const send = (value) => console.log(JSON.stringify(value));
const provider = require("node:path").basename(process.argv[1]);
if (process.argv.includes("launch-sniperflow")) {
  const child = require("node:child_process").spawnSync(
    process.execPath,
    [process.env.SNIPER_CLI, "workflow", "sniperflow", "Implement"],
    { stdio: "inherit" },
  );
  process.exit(child.status ?? 1);
}
const lines = readline.createInterface({ input: process.stdin });
if (provider === "claude" || provider === "opencode") {
  const input = [];
  lines.on("line", (line) => input.push(line));
  lines.on("close", () => respond({ message: { content: input.join("\n") } }));
} else lines.on("line", (line) => respond(JSON.parse(line)));
async function respond({ id, method, params, event, message }) {
  const agy = event === "user";
  if (method === "initialize") return send({ id, result: {} });
  if (method === "thread/start") {
    if (params.sandbox !== "read-only") process.exit(3);
    role = params.developerInstructions.match(/You are the (.*?) in RL/)[1];
    return send({ id, result: { thread: { id: "thread" } } });
  }
  if (method === "turn/steer") {
    fs.appendFileSync(
      process.env.SNIPER_LOG,
      JSON.stringify({ steer: true, role, pid: process.pid }) + "\n",
    );
    return;
  }
  if (!message && method !== "turn/start") return;
  let request;
  if (agy) {
    const argv = process.argv.slice(2);
    if (argv[argv.indexOf("--mode") + 1] !== "plan") process.exit(3);
    JSON.parse(
      fs.readFileSync(argv[argv.indexOf("--json-schema") + 1], "utf8"),
    );
  }
  if (message) {
    const [instructions, input] = message.content.split("\n");
    role = instructions.match(/You are the (.*?) in RL/)[1];
    request = input;
  } else request = params.input[0].text.split("\n")[0];
  const q = JSON.parse(request);
  fs.appendFileSync(
    process.env.SNIPER_LOG,
    JSON.stringify({ role, task: q.task, seconds: q.seconds }) + "\n",
  );
  if (!message) send({ id, result: { turn: { id: "turn" } } });
  const failReview = process.env.SNIPER_FAIL_REVIEW;
  if (failReview && role === "quality") {
    fs.writeFileSync(failReview, "interrupted");
    process.exit(11);
  }
  if (failReview && role === "orchestrator" && fs.existsSync(failReview))
    process.exit(12);
  const failVerify = process.env.SNIPER_FAIL_VERIFY;
  if (
    failVerify &&
    role.startsWith("writer") &&
    q.task.includes('"instructions":"Verify"')
  ) {
    fs.writeFileSync(failVerify, "interrupted");
    process.exit(11);
  }
  if (failVerify && role === "orchestrator" && fs.existsSync(failVerify))
    process.exit(12);
  if (process.env.SNIPER_HANG === role) return;
  const timeoutMarker = process.env.SNIPER_WRITER_TIMEOUT;
  if (role === "writer-1" && timeoutMarker && !fs.existsSync(timeoutMarker)) {
    fs.writeFileSync(timeoutMarker, "first assignment stalled");
    return;
  }
  let result = null,
    extensionSeconds = null;
  if (role === "orchestrator") {
    if (q.task.includes("Frame the objective"))
      result = {
        brief: "Implement task.",
        deadlines: [{ role: "specialist", seconds: 2 }],
      };
    else if (q.task.includes("Decide this extension"))
      result = { seconds: 5, rationale: "One bounded continuation." };
    else if (q.lastReview?.blocker && process.env.SNIPER_TRIM)
      result = {
        deadlines: [],
        action: "write",
        rationale: "Remove excess logic",
        assignments: [
          {
            files: ["feature.ts"],
            instructions: "Remove",
            acceptanceCheck: "feature.ts is absent",
            seconds: null,
          },
        ],
      };
    else if (
      timeoutMarker &&
      q.lastReview?.blocker?.includes("writer assignment")
    )
      result = {
        deadlines: [],
        action: "write",
        rationale: "Retry the unfinished file",
        assignments: [
          {
            files: ["feature.ts"],
            instructions: "Implement",
            acceptanceCheck: "feature.ts contains hello",
            seconds: 15,
          },
        ],
      };
    else if (!q.lastReview)
      result = {
        deadlines: [],
        action: "write",
        rationale: "Deliver changes",
        assignments: [
          {
            files: ["feature.ts"],
            instructions: "Implement",
            acceptanceCheck: "feature.ts contains hello",
            seconds: timeoutMarker ? 2 : null,
          },
          {
            files: ["example.css"],
            instructions: "Style",
            acceptanceCheck: "example.css exists",
            seconds: null,
          },
          {
            files: ["feature.ts"],
            instructions: "Verify",
            acceptanceCheck: "feature.ts exists",
            seconds: null,
          },
        ],
      };
    else
      result = {
        deadlines: [],
        action: "accept",
        rationale: "Reviewed",
        assignments: [],
      };
  } else if (role === "specialist")
    result = [
      {
        confidence: 1,
        claim: "Checked current files",
        evidence: "git ls-files",
      },
    ];
  else if (role === "product-owner" && q.task.includes("Define completion"))
    result = "Feature works.";
  else if (role.startsWith("writer")) {
    const job = JSON.parse(q.task.slice(q.task.indexOf('{"instructions"')));
    const gate = process.env.SNIPER_WRITER_GATE;
    if (gate && job.instructions === "Style") {
      const until = Date.now() + 6000;
      while (!fs.existsSync(gate) && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (!fs.existsSync(gate)) process.exit(9);
    }
    if (gate && job.instructions === "Verify") {
      if (!fs.existsSync(job.files[0])) process.exit(8);
      fs.writeFileSync(gate, "verified");
    }
    if (job.instructions === "Implement" && !q.followup) extensionSeconds = 5;
    else {
      const file = job.files[0];
      result = {
        summary: "Written",
        patch:
          job.instructions === "Verify"
            ? ""
            : "diff --git a/" +
              file +
              " b/" +
              file +
              "\nnew file mode 100644\n--- /dev/null\n+++ b/" +
              file +
              "\n@@ -0,0 +1 @@\n+hello\n",
      };
      if (agy && ["Implement", "Style"].includes(job.instructions)) {
        fs.writeFileSync(file, "hello\n");
        require("node:child_process").execFileSync("git", [
          "add",
          "-N",
          "--",
          file,
        ]);
        if (job.instructions === "Style") result.patch = "";
      }
      if (job.instructions === "Remove")
        result.patch =
          "diff --git a/feature.ts b/feature.ts\ndeleted file mode 100644\n--- a/feature.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-hello\n";
      if (job.instructions === "Verify" && !fs.existsSync(file))
        process.exit(8);
    }
  } else {
    const flag = process.env.SNIPER_REJECT;
    const reject = role === "product-owner" && flag && !fs.existsSync(flag);
    if (reject) fs.writeFileSync(flag, "rejected");
    result = {
      approved: !reject,
      reasons: reject ? "Needs clarification" : "Reviewed diff.",
    };
  }
  const gate = process.env.SNIPER_ACCEPT_GATE;
  if (gate && result?.action === "accept" && !fs.existsSync(gate)) {
    fs.writeFileSync(gate + ".ready", "");
    while (!fs.existsSync(gate))
      await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const report = {
    summary: "Final report",
    specialistQuestion: null,
    extensionSeconds,
    result,
  };
  if (process.env.SNIPER_CONSULT && !q.followup) {
    if (
      (role === "orchestrator" &&
        (q.task.includes("Frame the objective") ||
          q.task.includes("Decide this extension"))) ||
      role === "specialist"
    ) {
      report.specialistQuestion = "Which files are relevant?";
      report.result = null;
    }
  }
  if (provider === "claude") return send({ structured_output: report });
  if (provider === "opencode")
    return send({
      type: "text",
      sessionID: "ses_sniperflow",
      part: { text: JSON.stringify(report) },
    });
  if (agy)
    return send({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: require("node:crypto").randomUUID(),
        structured_output: report,
      },
    });
  send({
    method: "item/completed",
    params: {
      threadId: "thread",
      item: { type: "agentMessage", text: JSON.stringify(report) },
    },
  });
  send({
    method: "turn/completed",
    params: { threadId: "thread", turn: { status: "completed" } },
  });
}
