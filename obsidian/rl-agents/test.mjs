import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { buildSync } from "esbuild";
import { parseHTML } from "linkedom";

const build = buildSync({
  entryPoints: ["poll.ts"],
  format: "esm",
  write: false,
});
const { Poller, vaultPath } = await import(
  "data:text/javascript;base64," +
    Buffer.from(build.outputFiles[0].contents).toString("base64")
);
const snapshot = (revision, epoch = "one") => ({
  schemaVersion: 1,
  epoch,
  revision,
  host: { id: "abc", name: "Mac" },
  groups: [],
  observedAt: new Date().toISOString(),
});
function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("complete snapshots, stale responses, aborts, retry and restart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pending = [],
    calls = 0;
  const p = new Poller(
    "Mac",
    100,
    (signal) =>
      new Promise((resolve, reject) => {
        calls++;
        pending.push({ resolve, reject, signal });
      }),
    () => {},
  );
  p.start();
  t.mock.timers.tick(500);
  assert.equal(calls, 1);
  pending[0].resolve(snapshot(3));
  await tick();
  assert.equal(p.state.connection, "connected");
  t.mock.timers.tick(100);
  pending[1].resolve(snapshot(2));
  await tick();
  assert.equal(p.state.snapshot.revision, 3);
  t.mock.timers.tick(100);
  pending[2].reject(Error("offline"));
  await tick();
  assert.equal(p.state.connection, "disconnected");
  assert.equal(p.state.snapshot.revision, 3);
  t.mock.timers.tick(199);
  assert.equal(calls, 3);
  t.mock.timers.tick(1);
  pending[3].resolve(snapshot(1, "two"));
  await tick();
  assert.equal(p.state.snapshot.epoch, "two");
  t.mock.timers.tick(100);
  p.start();
  assert.ok(pending[4].signal.aborted);
  pending[5].resolve(snapshot(2, "two"));
  await tick();
  pending[4].resolve(snapshot(44, "one"));
  await tick();
  assert.equal(p.state.snapshot.epoch, "two");
  assert.equal(p.state.snapshot.revision, 2);
  t.mock.timers.tick(100);
  p.stop();
  assert.ok(pending[6].signal.aborted);
  pending[6].resolve(snapshot(3));
  await tick();
  t.mock.timers.tick(10000);
  assert.equal(calls, 7);
});
test("vault links accept only vault-relative markdown", () => {
  assert.equal(vaultPath("Tasks/a.md"), "Tasks/a.md");
  for (const p of [
    "/remote/x.md",
    "../x.md",
    "https://localhost/a.md",
    "C:\\x.md",
    "a/../x.md",
    "a.pdf",
    "//foo.md",
  ])
    assert.equal(vaultPath(p), undefined);
});
test("desktop view renders observations, preserves selection and scroll, and resolves links through Vault", async () => {
  const { document, HTMLElement } = parseHTML("<html><body></body></html>");
  HTMLElement.prototype.empty = function () {
    this.replaceChildren();
  };
  HTMLElement.prototype.addClass = function (c) {
    this.classList.add(c);
  };
  HTMLElement.prototype.createEl = function (tag, opts = {}) {
    const el = document.createElement(tag);
    if (opts.text) el.textContent = opts.text;
    if (opts.cls) el.className = opts.cls;
    this.appendChild(el);
    return el;
  };
  HTMLElement.prototype.createDiv = function () {
    return this.createEl("div");
  };
  class ItemView {
    constructor(leaf) {
      this.app = leaf.app;
      this.contentEl = document.createElement("div");
    }
    registerDomEvent(el, event, fn) {
      el.addEventListener(event, fn);
    }
  }
  class Plugin {
    addSettingTab() {}
    registerView(_, fn) {
      this.viewFactory = fn;
    }
    addCommand() {}
    addRibbonIcon() {}
  }
  class TFile {}
  const file = new TFile();
  let opened;
  const app = {
    vault: {
      getAbstractFileByPath: (p) => (p === "Tasks/demo.md" ? file : null),
    },
    workspace: { getLeaf: () => ({ openFile: (f) => (opened = f) }) },
  };
  const mod = new Module("rl-agent-ui");
  const require = mod.require.bind(mod);
  mod.require = (id) =>
    id === "obsidian"
      ? { ItemView, Plugin, TFile, PluginSettingTab: class {} }
      : require(id);
  mod._compile(readFileSync("main.js", "utf8"), "main.js");
  const plugin = new mod.exports.default();
  await plugin.onload();
  const view = plugin.viewFactory({ app });
  view.panel = view.contentEl.createDiv();
  const data = snapshot(1);
  data.groups = [
    {
      id: "run",
      workspaceId: "demo",
      title: "Demo",
      workflow: "sniperflow",
      note: "Tasks/demo.md",
      agents: [
        {
          id: "w1",
          role: "writer",
          state: "running",
          phase: "implementation",
          history: [],
        },
      ],
    },
  ];
  const state = {
    snapshot: data,
    connection: "connected",
    received: Date.now(),
  };
  let stopped = 0;
  view.pollers = [
    { host: { name: "GCP" }, poller: { state, stop: () => stopped++ } },
  ];
  view.render();
  assert.match(view.contentEl.textContent, /GCP · connected/);
  view.contentEl.querySelector(".rl-agent-row").click();
  view.contentEl.scrollTop = 15;
  state.connection = "disconnected";
  view.render();
  assert.match(view.contentEl.textContent, /last reported running/);
  assert.equal(view.contentEl.scrollTop, 15);
  const buttons = [...view.contentEl.querySelectorAll("button")];
  buttons.find((b) => b.textContent === "Task note").click();
  assert.equal(opened, file);
  assert.match(view.contentEl.textContent, /Run report unavailable/);
  await view.onClose();
  assert.equal(stopped, 1);
  assert.equal(view.contentEl.textContent, "");
});
