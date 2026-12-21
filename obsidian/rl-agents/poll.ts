import type { Snapshot } from "../../src/dashboard/model";
export function vaultPath(input: string | undefined) {
  if (
    !input ||
    !input.endsWith(".md") ||
    /[\\:\x00-\x1f]/.test(input) ||
    input.split("/").some((part) => !part || part === "." || part === "..")
  )
    return;
  return input;
}
export interface HostView {
  name: string;
  snapshot?: Snapshot;
  received?: number;
  connection: "connecting" | "connected" | "disconnected";
  error?: string;
}
export class Poller {
  readonly state: HostView;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private generation = 0;
  private failures = 0;
  constructor(
    name: string,
    private readonly interval: number,
    private readonly load: (signal: AbortSignal) => Promise<Snapshot>,
    private readonly changed: () => void,
    private readonly pinned?: string,
  ) {
    this.state = { name, connection: "connecting" };
  }
  start() {
    this.stop();
    void this.poll(this.generation);
  }
  stop() {
    this.generation++;
    clearTimeout(this.timer);
    this.controller?.abort();
  }
  private async poll(generation: number) {
    const controller = new AbortController();
    this.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const next = await this.load(controller.signal);
      if (generation !== this.generation || controller.signal.aborted) return;
      const previous = this.state.snapshot;
      if (
        next.schemaVersion !== 1 ||
        !next.host?.id ||
        !Array.isArray(next.groups) ||
        typeof next.epoch !== "string" ||
        !Number.isSafeInteger(next.revision)
      )
        throw Error("Incompatible service response");
      if (
        (this.pinned || previous) &&
        next.host.id !== (this.pinned ?? previous?.host.id)
      )
        throw Error("Host identity changed");
      if (
        !previous ||
        next.epoch !== previous.epoch ||
        next.revision >= previous.revision
      ) {
        this.state.snapshot = next;
        this.state.received = Date.now();
        this.state.connection = "connected";
        this.state.error = undefined;
      }
      this.failures = 0;
    } catch (e) {
      if (generation !== this.generation) return;
      this.state.connection = "disconnected";
      this.state.error = controller.signal.aborted
        ? "Request timed out"
        : e instanceof Error
          ? e.message
          : "Request failed";
      this.failures++;
    } finally {
      clearTimeout(timeout);
      if (generation === this.generation) {
        this.timer = setTimeout(
          () => void this.poll(generation),
          Math.min(60000, this.interval * 2 ** Math.min(5, this.failures)),
        );
        this.changed();
      }
    }
  }
}
