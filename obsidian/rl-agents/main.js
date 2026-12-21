"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// main.ts
var main_exports = {};
__export(main_exports, {
  default: () => RLAgents
});
module.exports = __toCommonJS(main_exports);
var import_obsidian = require("obsidian");
var import_node_fs = __toESM(require("node:fs"));
var import_node_os = __toESM(require("node:os"));
var import_node_path = __toESM(require("node:path"));
var import_node_http = __toESM(require("node:http"));

// poll.ts
function vaultPath(input) {
  if (!input || !input.endsWith(".md") || /[\\:\x00-\x1f]/.test(input) || input.split("/").some((part) => !part || part === "." || part === ".."))
    return;
  return input;
}
var Poller = class {
  constructor(name, interval, load, changed, pinned) {
    this.interval = interval;
    this.load = load;
    this.changed = changed;
    this.pinned = pinned;
    this.state = { name, connection: "connecting" };
  }
  state;
  timer;
  controller;
  generation = 0;
  failures = 0;
  start() {
    this.stop();
    void this.poll(this.generation);
  }
  stop() {
    this.generation++;
    clearTimeout(this.timer);
    this.controller?.abort();
  }
  async poll(generation) {
    const controller = new AbortController();
    this.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 5e3);
    try {
      const next = await this.load(controller.signal);
      if (generation !== this.generation || controller.signal.aborted) return;
      const previous = this.state.snapshot;
      if (next.schemaVersion !== 1 || !next.host?.id || !Array.isArray(next.groups) || typeof next.epoch !== "string" || !Number.isSafeInteger(next.revision))
        throw Error("Incompatible service response");
      if ((this.pinned || previous) && next.host.id !== (this.pinned ?? previous?.host.id))
        throw Error("Host identity changed");
      if (!previous || next.epoch !== previous.epoch || next.revision >= previous.revision) {
        this.state.snapshot = next;
        this.state.received = Date.now();
        this.state.connection = "connected";
        this.state.error = void 0;
      }
      this.failures = 0;
    } catch (e) {
      if (generation !== this.generation) return;
      this.state.connection = "disconnected";
      this.state.error = controller.signal.aborted ? "Request timed out" : e instanceof Error ? e.message : "Request failed";
      this.failures++;
    } finally {
      clearTimeout(timeout);
      if (generation === this.generation) {
        this.timer = setTimeout(
          () => void this.poll(generation),
          Math.min(6e4, this.interval * 2 ** Math.min(5, this.failures))
        );
        this.changed();
      }
    }
  }
};

// main.ts
var viewType = "rl-agents";
var home = import_node_path.default.join(import_node_os.default.homedir(), ".rl", "dashboard");
function settings() {
  const file = import_node_path.default.join(home, "hosts.json");
  const config = import_node_fs.default.existsSync(file) ? JSON.parse(import_node_fs.default.readFileSync(file, "utf8")) : {
    intervalSeconds: 5,
    hosts: [{ name: "Local", port: 47831, tokenFile: "token" }]
  };
  return validate(config);
}
function validate(config) {
  if (!Array.isArray(config.hosts) || config.hosts.length > 16 || new Set(config.hosts.map((h) => h.name)).size !== config.hosts.length)
    throw Error("Expected up to 16 uniquely named hosts");
  for (const host of config.hosts)
    if (!host.name || !Number.isInteger(host.port) || host.port < 1 || host.port > 65535 || !host.tokenFile || import_node_path.default.basename(host.tokenFile) !== host.tokenFile)
      throw Error("Invalid endpoint or token filename");
  config.intervalSeconds = config.intervalSeconds ?? 5;
  if (!Number.isInteger(config.intervalSeconds) || config.intervalSeconds < 2 || config.intervalSeconds > 60)
    throw Error("intervalSeconds must be 2\u201360");
  return config;
}
function fetchSnapshot(host, signal) {
  const file = import_node_path.default.join(home, host.tokenFile);
  const stat = import_node_fs.default.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 63) !== 0 || stat.uid !== process.getuid?.())
    throw Error("Credential must be an owner-only file");
  const token = import_node_fs.default.readFileSync(file, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid credential file");
  return new Promise((resolve, reject) => {
    const req = import_node_http.default.get(
      {
        hostname: "127.0.0.1",
        port: host.port,
        path: "/v1/agents",
        agent: false,
        signal,
        headers: { Authorization: "Bearer " + token }
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error("HTTP " + res.statusCode));
          return;
        }
        let bytes = 0;
        const chunks = [];
        res.on("data", (chunk) => {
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
      }
    );
    req.on("error", reject);
  });
}
var isActive = (s) => ["starting", "running", "waiting for input"].includes(s);
var AgentsView = class extends import_obsidian.ItemView {
  pollers = [];
  filter = "All";
  selected = "";
  panel;
  interval = 5e3;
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
      attr: { "aria-label": "Agent filter" }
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
      this.interval = config.intervalSeconds * 1e3;
      this.pollers = config.hosts.map((host) => ({
        host,
        poller: new Poller(
          host.name,
          this.interval,
          (signal) => fetchSnapshot(host, signal),
          () => this.render(),
          host.hostId
        )
      }));
      this.render();
      for (const h of this.pollers) h.poller.start();
    } catch (e) {
      this.panel.setText("Check ~/.rl/dashboard/hosts.json \u2014 " + String(e));
    }
  }
  async onClose() {
    for (const h of this.pollers) h.poller.stop();
    this.pollers = [];
    this.contentEl.empty();
  }
  link(el, label, ref) {
    const p = vaultPath(ref);
    const file = p ? this.app.vault.getAbstractFileByPath(p) : null;
    if (file instanceof import_obsidian.TFile)
      el.createEl("button", { text: label }).onclick = () => void this.app.workspace.getLeaf("tab").openFile(file);
    else
      el.createEl("small", {
        text: label + " unavailable \xB7 " + (p ?? "configure a vault-relative .md path")
      });
  }
  details(el, group, row, host) {
    const fields = {
      Objective: group.objective ?? group.title,
      Workspace: group.workspaceId,
      Run: group.id,
      Repository: group.repository,
      Branch: group.branch,
      "Task worktree": group.worktree,
      "Agent worktree": row?.worktree ?? group.worktree,
      "Related roles": [
        ...new Set(
          group.agents.filter((a) => a.id !== row?.id).map((a) => a.role)
        )
      ].join(", ") || void 0,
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
      "Agent review": row?.review
    };
    const dl = el.createEl("dl");
    for (const [k, v] of Object.entries(fields)) {
      dl.createEl("dt", { text: k });
      dl.createEl("dd", { text: v ?? "Unavailable" });
    }
    if (row?.history.length) {
      const list = el.createEl("ul");
      for (const entry of row.history)
        list.createEl("li", { text: entry.at + " \xB7 " + entry.text });
    }
    this.link(el, "Task note", host.notes?.[group.workspaceId] ?? group.note);
    this.link(el, "Run report", host.reports?.[group.id] ?? group.report);
  }
  render() {
    const scroll = this.contentEl.scrollTop;
    this.panel.empty();
    if (!this.pollers.length)
      this.panel.createEl("p", { text: "No hosts configured." });
    for (const { host, poller } of this.pollers) {
      const { snapshot, received, connection, error } = poller.state;
      const freshness = connection === "connected" && received && Date.now() - received > this.interval + 6e3 ? "stale" : connection;
      this.panel.createEl("h3", { text: host.name + " \xB7 " + freshness });
      this.panel.createEl("small", {
        text: [snapshot?.host.name, snapshot?.observedAt, error].filter(Boolean).join(" \xB7 ") || "Connecting\u2026"
      });
      if (!snapshot) continue;
      let shown = false;
      for (const group of snapshot.groups) {
        const completedRun = ["accepted", "completed", "cancelled", "failed", "stopped"].includes(
          group.runState ?? group.outcome ?? ""
        ) && Date.now() - Date.parse(group.updatedAt) < 864e5;
        const rows = group.agents.filter(
          (a) => this.filter === "All" || this.filter === "Active" && isActive(a.state) || this.filter === "Needs input" && (a.question || a.state === "waiting for input") || this.filter === "Recently completed" && (completedRun || !!a.endedAt && Date.now() - Date.parse(a.endedAt) < 864e5)
        );
        if (!rows.length && (group.agents.length || this.filter !== "All" && !(completedRun && this.filter === "Recently completed")))
          continue;
        shown = true;
        const section = this.panel.createEl("section");
        section.createEl("h4", {
          text: group.title + " \xB7 " + group.workflow + " \xB7 " + group.id.slice(0, 8)
        });
        if (!rows.length) this.details(section, group, void 0, host);
        for (const row of rows) {
          const key = JSON.stringify([
            host.name,
            snapshot.host.id,
            group.id,
            row.id
          ]);
          const b = section.createEl("button", {
            cls: "rl-agent-row",
            text: row.role + " \xB7 " + (row.phase ?? "\u2014") + " \xB7 " + (freshness === "connected" ? "" : "last reported ") + row.state
          });
          b.setAttribute("aria-expanded", String(this.selected === key));
          b.onclick = () => {
            this.selected = this.selected === key ? "" : key;
            this.render();
          };
          section.createEl("small", {
            text: (row.history.at(-1)?.text ?? "No activity reported") + " \xB7 observed " + (row.observedAt ?? "unavailable") + " \xB7 activity " + (row.activityAt ?? "unavailable")
          });
          if (this.selected === key) this.details(section, group, row, host);
        }
      }
      if (!shown)
        this.panel.createEl("p", { text: "No matching observations." });
      if (snapshot.truncated)
        this.panel.createEl("small", {
          text: "Showing a bounded selection of recent observations."
        });
    }
    this.contentEl.scrollTop = scroll;
  }
};
var DashboardSettings = class extends import_obsidian.PluginSettingTab {
  constructor(app, owner) {
    super(app, owner);
  }
  display() {
    this.containerEl.empty();
    this.containerEl.createEl("p", {
      text: "Configure named loopback ports, credential filenames, and vault-relative note mappings. Settings live on this machine in ~/.rl/dashboard/hosts.json."
    });
    const input = this.containerEl.createEl("textarea", {
      attr: { rows: 14, "aria-label": "Host configuration" }
    });
    try {
      input.value = JSON.stringify(settings(), null, 2);
    } catch {
      input.value = "";
    }
    this.containerEl.createEl("button", { text: "Save hosts" }).onclick = () => {
      try {
        const config = validate(JSON.parse(input.value));
        import_node_fs.default.mkdirSync(home, { recursive: true, mode: 448 });
        const tmp = import_node_path.default.join(home, "hosts-" + crypto.randomUUID() + ".tmp");
        import_node_fs.default.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", {
          flag: "wx",
          mode: 384
        });
        import_node_fs.default.renameSync(tmp, import_node_path.default.join(home, "hosts.json"));
        for (const leaf of this.app.workspace.getLeavesOfType(viewType))
          if (leaf.view instanceof AgentsView) leaf.view.reload();
        new import_obsidian.Notice("RL Agents hosts saved");
      } catch (e) {
        new import_obsidian.Notice("Unable to save hosts: " + String(e));
      }
    };
  }
};
var RLAgents = class extends import_obsidian.Plugin {
  async onload() {
    this.addSettingTab(new DashboardSettings(this.app, this));
    this.registerView(viewType, (leaf) => new AgentsView(leaf));
    const open = async () => {
      const leaf = this.app.workspace.getLeavesOfType(viewType)[0] ?? this.app.workspace.getRightLeaf(false);
      if (leaf) {
        await leaf.setViewState({ type: viewType, active: true });
        await this.app.workspace.revealLeaf(leaf);
      }
    };
    this.addCommand({ id: "open", name: "Open RL Agents", callback: open });
    this.addRibbonIcon("activity", "Open RL Agents", open);
  }
};
