import {
  ItemView,
  Plugin,
  TFile,
  PluginSettingTab,
  App,
  Notice,
} from "obsidian";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { Group, Observation, Snapshot } from "../../src/dashboard/model";
import { Poller, vaultPath } from "./poll";

const viewType = "rl-agents";
const home = path.join(os.homedir(), ".rl", "dashboard");
interface Endpoint {
  name: string;
  port: number;
  tokenFile: string;
  hostId?: string;
  notes?: Record<string, string>;
  reports?: Record<string, string>;
}
interface Settings {
  intervalSeconds: number;
  hosts: Endpoint[];
}
function settings(): Settings {
  const file = path.join(home, "hosts.json");
  const config: Settings = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8"))
    : {
        intervalSeconds: 5,
        hosts: [{ name: "Local", port: 47831, tokenFile: "token" }],
      };
  return validate(config);
}
function validate(config: Settings) {
  if (
    !Array.isArray(config.hosts) ||
    config.hosts.length > 16 ||
    new Set(config.hosts.map((h) => h.name)).size !== config.hosts.length
  )
    throw Error("Expected up to 16 uniquely named hosts");
  for (const host of config.hosts)
    if (
      !host.name ||
      !Number.isInteger(host.port) ||
      host.port < 1 ||
      host.port > 65535 ||
      !host.tokenFile ||
      path.basename(host.tokenFile) !== host.tokenFile
    )
      throw Error("Invalid endpoint or token filename");
  config.intervalSeconds = config.intervalSeconds ?? 5;
  if (
    !Number.isInteger(config.intervalSeconds) ||
    config.intervalSeconds < 2 ||
    config.intervalSeconds > 60
  )
    throw Error("intervalSeconds must be 2–60");
  return config;
}
function fetchSnapshot(host: Endpoint, signal: AbortSignal): Promise<Snapshot> {
  const file = path.join(home, host.tokenFile);
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    throw Error("Credential must be an owner-only file");
  const token = fs.readFileSync(file, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid credential file");
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port: host.port,
        path: "/v1/agents",
        agent: false,
        signal,
        headers: { Authorization: "Bearer " + token },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error("HTTP " + res.statusCode));
          return;
        }
        let bytes = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 4 * 1024 * 1024) req.destroy(Error("Snapshot too large"));
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(Error("Invalid snapshot"));
          }
        });
      },
    );
    req.on("error", reject);
  });
}
const isActive = (s: string) =>
  ["starting", "running", "waiting for input"].includes(s);
class AgentsView extends ItemView {
  private pollers: { host: Endpoint; poller: Poller }[] = [];
  private filter = "All";
  private selected = "";
  private panel!: HTMLElement;
  private interval = 5000;
  getViewType() {
    return viewType;
  }
  getDisplayText() {
    return "RL Agents";
  }
  getIcon() {
    return "activity";
  }
  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("rl-agents");
    const select = this.contentEl.createEl("select", {
      attr: { "aria-label": "Agent filter" },
    });
    for (const option of ["All", "Active", "Needs input", "Recently completed"])
      select.createEl("option", { text: option });
    this.registerDomEvent(select, "change", () => {
      this.filter = select.value;
      this.render();
    });
    this.panel = this.contentEl.createDiv();
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!document.hidden) this.render();
    });
    this.reload();
  }
  reload() {
    for (const h of this.pollers) h.poller.stop();
    this.pollers = [];
    try {
      const config = settings();
      this.interval = config.intervalSeconds * 1000;
      this.pollers = config.hosts.map((host) => ({
        host,
        poller: new Poller(
          host.name,
          this.interval,
          (signal) => fetchSnapshot(host, signal),
          () => this.render(),
          host.hostId,
        ),
      }));
      this.render();
      for (const h of this.pollers) h.poller.start();
    } catch (e) {
      this.panel.setText("Check ~/.rl/dashboard/hosts.json — " + String(e));
    }
  }
  async onClose() {
    for (const h of this.pollers) h.poller.stop();
    this.pollers = [];
    this.contentEl.empty();
  }
  private link(el: HTMLElement, label: string, ref?: string) {
    const p = vaultPath(ref);
    const file = p ? this.app.vault.getAbstractFileByPath(p) : null;
    if (file instanceof TFile)
      el.createEl("button", { text: label }).onclick = () =>
        void this.app.workspace.getLeaf("tab").openFile(file);
    else
      el.createEl("small", {
        text:
          label +
          " unavailable · " +
          (p ?? "configure a vault-relative .md path"),
      });
  }
  private details(
    el: HTMLElement,
    group: Group,
    row: Observation | undefined,
    host: Endpoint,
  ) {
    const fields: Record<string, string | undefined> = {
      Objective: group.objective ?? group.title,
      Workspace: group.workspaceId,
      Run: group.id,
      Repository: group.repository,
      Branch: group.branch,
      "Task worktree": group.worktree,
      "Agent worktree": row?.worktree ?? group.worktree,
      "Related roles":
        [
          ...new Set(
            group.agents.filter((a) => a.id !== row?.id).map((a) => a.role),
          ),
        ].join(", ") || undefined,
      "Recorded run state": group.runState,
      "Workflow outcome": group.outcome,
      "Workflow review": group.review,
      "Last reported state": row?.lastReportedState ?? row?.state,
      Task: row?.task,
      Harness: row?.harness,
      Model: row?.model,
      Role: row?.role,
      Phase: row?.phase,
      Session: row?.sessionId,
      Agent: row?.agentId ?? row?.id,
      Attempt: row?.attemptId,
      Parent: row?.parent,
      Started: row?.startedAt,
      Ended: row?.endedAt,
      "Last observed": row?.observedAt,
      "Last activity": row?.activityAt,
      "Pending input": row?.question,
      Result: row?.result,
      "Agent review": row?.review,
    };
    const dl = el.createEl("dl");
    for (const [k, v] of Object.entries(fields)) {
      dl.createEl("dt", { text: k });
      dl.createEl("dd", { text: v ?? "Unavailable" });
    }
    if (row?.history.length) {
      const list = el.createEl("ul");
      for (const entry of row.history)
        list.createEl("li", { text: entry.at + " · " + entry.text });
    }
    this.link(el, "Task note", host.notes?.[group.workspaceId] ?? group.note);
    this.link(el, "Run report", host.reports?.[group.id] ?? group.report);
  }
  private render() {
    const scroll = this.contentEl.scrollTop;
    this.panel.empty();
    if (!this.pollers.length)
      this.panel.createEl("p", { text: "No hosts configured." });
    for (const { host, poller } of this.pollers) {
      const { snapshot, received, connection, error } = poller.state;
      const freshness =
        connection === "connected" &&
        received &&
        Date.now() - received > this.interval + 6000
          ? "stale"
          : connection;
      this.panel.createEl("h3", { text: host.name + " · " + freshness });
      this.panel.createEl("small", {
        text:
          [snapshot?.host.name, snapshot?.observedAt, error]
            .filter(Boolean)
            .join(" · ") || "Connecting…",
      });
      if (!snapshot) continue;
      let shown = false;
      for (const group of snapshot.groups) {
        const completedRun =
          ["accepted", "completed", "cancelled", "failed", "stopped"].includes(
            group.runState ?? group.outcome ?? "",
          ) && Date.now() - Date.parse(group.updatedAt) < 86400000;
        const rows = group.agents.filter(
          (a) =>
            this.filter === "All" ||
            (this.filter === "Active" && isActive(a.state)) ||
            (this.filter === "Needs input" &&
              (a.question || a.state === "waiting for input")) ||
            (this.filter === "Recently completed" &&
              (completedRun ||
                (!!a.endedAt &&
                  Date.now() - Date.parse(a.endedAt) < 86400000))),
        );
        if (
          !rows.length &&
          (group.agents.length ||
            (this.filter !== "All" &&
              !(completedRun && this.filter === "Recently completed")))
        )
          continue;
        shown = true;
        const section = this.panel.createEl("section");
        section.createEl("h4", {
          text:
            group.title + " · " + group.workflow + " · " + group.id.slice(0, 8),
        });
        if (!rows.length) this.details(section, group, undefined, host);
        for (const row of rows) {
          const key = JSON.stringify([
            host.name,
            snapshot.host.id,
            group.id,
            row.id,
          ]);
          const b = section.createEl("button", {
            cls: "rl-agent-row",
            text:
              row.role +
              " · " +
              (row.phase ?? "—") +
              " · " +
              (freshness === "connected" ? "" : "last reported ") +
              row.state,
          });
          b.setAttribute("aria-expanded", String(this.selected === key));
          b.onclick = () => {
            this.selected = this.selected === key ? "" : key;
            this.render();
          };
          section.createEl("small", {
            text:
              (row.history.at(-1)?.text ?? "No activity reported") +
              " · observed " +
              (row.observedAt ?? "unavailable") +
              " · activity " +
              (row.activityAt ?? "unavailable"),
          });
          if (this.selected === key) this.details(section, group, row, host);
        }
      }
      if (!shown)
        this.panel.createEl("p", { text: "No matching observations." });
      if (snapshot.truncated)
        this.panel.createEl("small", {
          text: "Showing a bounded selection of recent observations.",
        });
    }
    this.contentEl.scrollTop = scroll;
  }
}
class DashboardSettings extends PluginSettingTab {
  constructor(app: App, owner: Plugin) {
    super(app, owner);
  }
  display() {
    this.containerEl.empty();
    this.containerEl.createEl("p", {
      text: "Configure named loopback ports, credential filenames, and vault-relative note mappings. Settings live on this machine in ~/.rl/dashboard/hosts.json.",
    });
    const input = this.containerEl.createEl("textarea", {
      attr: { rows: 14, "aria-label": "Host configuration" },
    });
    try {
      input.value = JSON.stringify(settings(), null, 2);
    } catch {
      input.value = "";
    }
    this.containerEl.createEl("button", { text: "Save hosts" }).onclick =
      () => {
        try {
          const config = validate(JSON.parse(input.value));
          fs.mkdirSync(home, { recursive: true, mode: 0o700 });
          const tmp = path.join(home, "hosts-" + crypto.randomUUID() + ".tmp");
          fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", {
            flag: "wx",
            mode: 0o600,
          });
          fs.renameSync(tmp, path.join(home, "hosts.json"));
          for (const leaf of this.app.workspace.getLeavesOfType(viewType))
            if (leaf.view instanceof AgentsView) leaf.view.reload();
          new Notice("RL Agents hosts saved");
        } catch (e) {
          new Notice("Unable to save hosts: " + String(e));
        }
      };
  }
}
export default class RLAgents extends Plugin {
  async onload() {
    this.addSettingTab(new DashboardSettings(this.app, this));
    this.registerView(viewType, (leaf) => new AgentsView(leaf));
    const open = async () => {
      const leaf =
        this.app.workspace.getLeavesOfType(viewType)[0] ??
        this.app.workspace.getRightLeaf(false);
      if (leaf) {
        await leaf.setViewState({ type: viewType, active: true });
        await this.app.workspace.revealLeaf(leaf);
      }
    };
    this.addCommand({ id: "open", name: "Open RL Agents", callback: open });
    this.addRibbonIcon("activity", "Open RL Agents", open);
  }
}
