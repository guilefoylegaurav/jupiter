import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import {
  HelperError,
  type AppInfo,
  type HelperFailure,
  type WindowInfo,
  type WindowSnapshot,
} from "./models.js";
import {
  asObject,
  failureOf,
  parseApps,
  parsePing,
  parseSnapshot,
  parseWindows,
  type Reply,
} from "./parse.js";

/** How long each kind of request may take before it fails (values from Sleight). */
const TIMEOUT_MS = {
  ping: 10_000,
  list: 10_000,
  read: 20_000,
  quit: 1_000,
} as const;

/** How long to wait for the process to exit before escalating the signal. */
const EXIT_GRACE_MS = 1_000;

type TransportKind = Extract<HelperFailure, { source: "transport" }>["kind"];

type Settled = { ok: true; reply: Reply } | { ok: false; failure: HelperFailure };

type Pending = {
  tag: number;
  resolve: (reply: Reply) => void;
  reject: (error: HelperError) => void;
  timer: NodeJS.Timeout;
};

/**
 * Owns one hush-helper child process speaking JSON lines on stdin/stdout.
 * One request is in flight at a time: the task loop is sequential, and a
 * timer that starts while queued behind another request would be dishonest.
 * Replies are matched by the echoed `tag`, so a reply that arrives after its
 * request timed out is never mistaken for the next request's reply.
 */
export class HelperProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending: Pending | null = null;
  private nextTag = 1;

  constructor(private readonly binaryPath: string) {}

  /** Spawns the helper and confirms it answers `ping`. */
  async start(): Promise<void> {
    if (this.child) throw new Error("helper already started");
    const child = spawn(this.binaryPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;

    createInterface({ input: child.stdout }).on("line", (line) => {
      this.onLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(`[helper] ${chunk.toString()}`);
    });
    child.on("error", (error) => {
      this.failPending("exited", `helper process error: ${error.message}`);
    });
    child.stdin.on("error", (error) => {
      this.failPending("exited", `helper stdin closed: ${error.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      this.failPending("exited", `helper exited (code ${String(code)}, signal ${String(signal)})`);
    });

    parsePing(await this.request({ cmd: "ping" }, TIMEOUT_MS.ping));
  }

  /** Asks the helper to quit; escalates to SIGTERM, then SIGKILL, if it lingers. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      await this.request({ cmd: "quit" }, TIMEOUT_MS.quit);
    } catch (error) {
      // Escalation below handles a helper that did not acknowledge quit.
      console.warn(`helper did not acknowledge quit: ${describe(error)}`);
    }
    if (await waitForExit(child, EXIT_GRACE_MS)) return;
    // SIGTERM lets the helper release Hush's off-screen window lane.
    child.kill("SIGTERM");
    if (await waitForExit(child, EXIT_GRACE_MS)) return;
    child.kill("SIGKILL");
  }

  async apps(query?: string): Promise<AppInfo[]> {
    return parseApps(await this.request({ cmd: "apps", query }, TIMEOUT_MS.list));
  }

  async windows(pid: number): Promise<WindowInfo[]> {
    return parseWindows(await this.request({ cmd: "windows", pid }, TIMEOUT_MS.list));
  }

  /** Reads one window. The helper records this read as delivered to the caller. */
  async read(pid: number, window: number): Promise<WindowSnapshot> {
    return parseSnapshot(await this.request({ cmd: "read", pid, window }, TIMEOUT_MS.read));
  }

  private request(body: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
    const child = this.child;
    if (!child) {
      return Promise.reject(
        new HelperError({ source: "transport", kind: "exited", message: "helper is not running" }),
      );
    }
    if (this.pending) {
      return Promise.reject(new Error("a helper request is already in flight"));
    }
    const tag = this.nextTag++;
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failPending(
          "timeout",
          `no reply to "${String(body.cmd)}" within ${String(timeoutMs)} ms`,
        );
      }, timeoutMs);
      this.pending = { tag, resolve, reject, timer };
      child.stdin.write(`${JSON.stringify({ ...body, tag })}\n`);
    });
  }

  private onLine(line: string): void {
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.failPending("bad_reply", "helper wrote a line that is not JSON");
      return;
    }
    const reply = asObject(value);
    if (!reply) {
      this.failPending("bad_reply", "helper reply is not a JSON object");
      return;
    }
    const pending = this.pending;
    if (!pending) {
      console.warn("dropped a helper reply with no request in flight");
      return;
    }
    if (reply.tag === undefined) {
      // The helper replies untagged only to an unparseable request or a failed
      // startup; either way the tagged reply we are waiting for will not come.
      const failure = failureOf(reply) ?? {
        source: "transport",
        kind: "bad_reply",
        message: "untagged helper reply",
      };
      this.settle(pending, { ok: false, failure });
      return;
    }
    if (reply.tag !== pending.tag) {
      console.warn(`dropped a late helper reply (tag ${JSON.stringify(reply.tag)})`);
      return;
    }
    const failure = failureOf(reply);
    this.settle(pending, failure ? { ok: false, failure } : { ok: true, reply });
  }

  private settle(pending: Pending, result: Settled): void {
    clearTimeout(pending.timer);
    this.pending = null;
    if (result.ok) pending.resolve(result.reply);
    else pending.reject(new HelperError(result.failure));
  }

  private failPending(kind: TransportKind, message: string): void {
    if (!this.pending) return;
    this.settle(this.pending, { ok: false, failure: { source: "transport", kind, message } });
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, ms);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
