import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { parseArgs } from "node:util";
import { dashboardGroups } from "./snapshot.js";
import type { Snapshot } from "./model.js";

function privateValue(file: string, initial: () => string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(file)) {
    const tmp = file + "." + randomUUID();
    fs.writeFileSync(tmp, initial() + "\n", { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      fs.unlinkSync(tmp);
    }
  }
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Expected owner-only regular file: " + file);
  return fs.readFileSync(file, "utf8").trim();
}
export function dashboardServer(
  root: string,
  credentials: string,
  hostName = os.hostname(),
) {
  const token = privateValue(path.join(credentials, "token"), () =>
    randomBytes(32).toString("hex"),
  );
  const host = {
    id: privateValue(path.join(credentials, "host-id"), randomUUID),
    name: hostName,
  };
  if (!/^[0-9a-f]{64}$/.test(token))
    throw new Error("Invalid dashboard credential file");
  const expected = Buffer.from("Bearer " + token);
  const epoch = randomUUID(),
    started = Date.now();
  let revision = 0;
  let cached: Snapshot | undefined;
  return http.createServer(
    { headersTimeout: 5000, requestTimeout: 5000 },
    (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json");
      const actual = Buffer.from(req.headers.authorization ?? "");
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      ) {
        res.writeHead(401).end("{}");
        return;
      }
      if (req.method !== "GET") {
        res.writeHead(405, { Allow: "GET" }).end("{}");
        return;
      }
      if (req.url !== "/v1/agents" && req.url !== "/v1/status") {
        res.writeHead(404).end("{}");
        return;
      }
      try {
        if (req.url === "/v1/status") {
          res.end(
            JSON.stringify({
              schemaVersion: 1,
              host,
              epoch,
              observedAt: new Date().toISOString(),
            }),
          );
          return;
        }
        if (!cached || Date.now() - Date.parse(cached.observedAt) >= 1000)
          cached = {
            schemaVersion: 1,
            host,
            epoch,
            revision: ++revision,
            observedAt: new Date().toISOString(),
            ...dashboardGroups(root, started),
          };
        res.end(JSON.stringify(cached));
      } catch {
        res.writeHead(503).end('{"error":"State temporarily unavailable"}');
      }
    },
  );
}
export async function dashboardCommand(root: string, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      port: { type: "string", default: "47831" },
      name: { type: "string" },
    },
  });
  if (positionals[0] === "report" && positionals.length === 2) {
    const run = dashboardGroups(root, Date.now()).groups.find(
      (g) => g.id === positionals[1] && g.workflow !== "sessions",
    );
    if (!run)
      throw new Error("Run absent from the retained dashboard snapshot");
    const lines = [
      run.title,
      run.workflow + " " + run.id,
      "Observed: " + run.updatedAt,
      run.objective ?? "",
      "Recorded run state: " + (run.runState ?? "unavailable"),
      "Recorded outcome: " + (run.outcome ?? "unavailable"),
      "Review: " + (run.review ?? "unavailable"),
    ];
    for (const a of run.agents)
      lines.push(
        [a.role, a.state, a.result, a.review].filter(Boolean).join(" · "),
      );
    console.log(
      "# RL run report\n\n" +
        lines
          .join("\n")
          .split("\n")
          .map((l) => "    " + l)
          .join("\n"),
    );
    return 0;
  }
  if (positionals.join(" ") !== "serve")
    throw new Error("Usage: rl dashboard serve [--port 47831] [--name HOST]");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid dashboard port");
  const credentials = path.join(os.homedir(), ".rl", "dashboard");
  const server = dashboardServer(root, credentials, values.name);
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      server.close();
      server.closeAllConnections();
    };
    server.once("error", reject);
    server.once("close", () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    });
    server.listen(port, "127.0.0.1", () => {
      console.error(
        "RL Agents listening on 127.0.0.1:" +
          port +
          "; credential file " +
          path.join(credentials, "token"),
      );
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  });
  return 0;
}
