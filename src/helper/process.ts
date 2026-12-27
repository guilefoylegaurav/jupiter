import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import {
  HelperError,
  type ActRequest,
  type ActResult,
  type AppInfo,
  type Frame,
  type HelperFailure,
  type MenuEntry,
  type RecordingMark,
  type ScriptLanguage,
  type ScriptResult,
  type WindowInfo,
  type WindowPages,
  type WindowPicture,
  type WindowSnapshot,
} from "./models.js";
import {
  asObject,
  failureOf,
  parseActReply,
  parseApps,
  parseMenus,
  parsePages,
  parsePicture,
  parsePing,
  parseRecording,
  parseScriptReply,
  parseSnapshot,
  parseWindows,
  type Reply,
} from "./parse.js";

/** How long each kind of request may take before it fails (values from Sleight). */
const TIMEOUT_MS = {
  ping: 10_000,
  list: 10_000,
  read: 20_000,
  /** Validation read + perform + settle (up to 3 s) + the read afterwards. */
  act: 25_000,
  /** The same, plus the longest timeline Jupiter sends (20 s). */
  timeline: 45_000,
  /** Long enough for the user to answer macOS's own question about controlling the app. */
  script: 60_000,
  /** Writes the whole video. */
  recordStop: 120_000,
  quit: 1_000,
} as const;

/** A stuck helper gets this long after "quit" before SIGTERM. */
const EXIT_GRACE_MS = 1_000;
/** Giving windows back to the user's screen takes up to 3 s each; a killed helper leaves them. */
const RELEASE_GRACE_MS = 10_000;

type TransportKind = Extract<HelperFailure, { source: "transport" }>["kind"];

type Settled = { ok: true; reply: Reply } | { ok: false; failure: HelperFailure };

type Pending = {
  tag: number;
  resolve: (reply: Reply) => void;
  reject: (error: HelperError) => void;
  timer: NodeJS.Timeout;
};

/**
 * Owns one jupiter-helper child process speaking JSON lines on stdin/stdout.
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

    // After a restart, the old process's late output and exit must not touch the new one.
    const current = (): boolean => this.child === child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (current()) this.onLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(`[helper] ${chunk.toString()}`);
    });
    child.on("error", (error) => {
      if (current()) this.failPending("exited", `helper process error: ${error.message}`);
    });
    child.stdin.on("error", (error) => {
      if (current()) this.failPending("exited", `helper stdin closed: ${error.message}`);
    });
    child.on("exit", (code, signal) => {
      if (!current()) return;
      this.child = null;
      this.failPending("exited", `helper exited (code ${String(code)}, signal ${String(signal)})`);
    });

    parsePing(await this.request({ cmd: "ping" }, TIMEOUT_MS.ping));
  }

  /** Asks the helper to quit; escalates to SIGTERM, then SIGKILL, if it lingers. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    let grace = EXIT_GRACE_MS;
    try {
      await this.request({ cmd: "quit" }, TIMEOUT_MS.quit);
      grace = RELEASE_GRACE_MS;
    } catch (error) {
      // Escalation below handles a helper that did not acknowledge quit.
      console.warn(`helper did not acknowledge quit: ${describe(error)}`);
    }
    if (!(await waitForExit(child, grace))) {
      // SIGTERM lets the helper release Hush's off-screen window lane.
      child.kill("SIGTERM");
      if (!(await waitForExit(child, RELEASE_GRACE_MS))) child.kill("SIGKILL");
    }
    if (this.child === child) this.child = null;
  }

  /**
   * Replaces a helper in an unknown state (after an `act` timed out). The new process has
   * a new session, so IDs from earlier reads are refused until the window is read again.
   */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async apps(query?: string): Promise<AppInfo[]> {
    return parseApps(await this.request({ cmd: "apps", query }, TIMEOUT_MS.list));
  }

  async windows(pid: number): Promise<WindowInfo[]> {
    return parseWindows(await this.request({ cmd: "windows", pid }, TIMEOUT_MS.list));
  }

  /** Every menu bar item of an app, without opening a menu. */
  async menus(pid: number): Promise<MenuEntry[]> {
    return parseMenus(await this.request({ cmd: "menus", pid }, TIMEOUT_MS.list));
  }

  /** Reads one window. The helper records this read as delivered to the caller. */
  async read(pid: number, window: number): Promise<WindowSnapshot> {
    return parseSnapshot(await this.request({ cmd: "read", pid, window }, TIMEOUT_MS.read));
  }

  /**
   * Whether the window's web pages are loading. Reads no page content and sends no input. The
   * caller bounds the wait; a late reply is dropped by its tag.
   */
  async pages(pid: number, window: number, timeoutMs: number): Promise<WindowPages> {
    return parsePages(await this.request({ cmd: "pages", pid, window }, timeoutMs));
  }

  /**
   * Sends one input, once. Once the request is written, any failure to get a clear
   * answer (timeout, exit, garbled reply) is `uncertain`, never `rejected`.
   */
  async act(request: ActRequest): Promise<ActResult> {
    const { input, ...where } = request;
    // The helper reads `"expect": null` as a malformed expect, so an untargeted type omits it.
    const fields =
      input.op === "type" && input.id === null ? { op: input.op, text: input.text } : input;
    const body = { cmd: "act", ...where, ...fields, observe: true };
    let reply: Reply;
    try {
      const timeout = input.op === "timeline" ? TIMEOUT_MS.timeline : TIMEOUT_MS.act;
      reply = await this.exchange(body, timeout);
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      const { kind, message } = error.failure;
      if (kind === "not_running") {
        return { kind: "rejected", reason: kind, message, planned: null, current: null };
      }
      return { kind: "uncertain", message, transport: true };
    }
    return parseActReply(reply);
  }

  /** A picture of the window, or of the part of it given in window points. */
  async see(pid: number, window: number, region: Frame | null): Promise<WindowPicture> {
    const part = region ? { region: [region.x, region.y, region.w, region.h] } : {};
    return parsePicture(await this.request({ cmd: "see", pid, window, ...part }, TIMEOUT_MS.read));
  }

  /** Runs a script once. The caller must have checked it, and in Ask mode have the user's approval for this source. */
  async script(language: ScriptLanguage, source: string, nonce: string): Promise<ScriptResult> {
    try {
      const body = { cmd: "script", language, source, nonce };
      return parseScriptReply(await this.exchange(body, TIMEOUT_MS.script));
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      const { kind, message } = error.failure;
      if (kind === "not_running") return { kind: "refused", message };
      return { kind: "uncertain", message, transport: true };
    }
  }

  async recordStart(pid: number, window: number): Promise<number> {
    return parseRecording(
      await this.request({ cmd: "record_start", pid, window }, TIMEOUT_MS.list),
    );
  }

  /** Writes the video to `out`, a new file. */
  async recordStop(recording: number, out: string, marks: RecordingMark[]): Promise<void> {
    await this.request(
      { cmd: "record_stop", recording, out, marks, label: "Jupiter" },
      TIMEOUT_MS.recordStop,
    );
  }

  /** A request whose `ok: false` reply is an error. */
  private async request(body: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
    const reply = await this.exchange(body, timeoutMs);
    const failure = failureOf(reply);
    if (failure) throw new HelperError(failure);
    return reply;
  }

  /** Writes one request and resolves with its tagged reply, whatever its `ok`. */
  private exchange(body: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
    const child = this.child;
    if (!child) {
      return Promise.reject(
        new HelperError({
          source: "transport",
          kind: "not_running",
          message: "helper is not running",
        }),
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
    this.settle(pending, { ok: true, reply });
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
