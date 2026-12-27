/**
 * Waiting for a web page that an input may have opened. The helper's own settle wait ends
 * once the browser's controls go quiet, which is before a new page arrives, so the result
 * the model saw showed the old page and it typed the address again (2026-12-27 trace). This
 * never sends input.
 *
 * Flow: input delivered -> a link, Return in a field, or a page that already started to
 * change -> ask the helper whether a page loads -> wait while it does, up to a limit ->
 * the caller reads the window once more.
 */

import {
  HelperError,
  type ActInput,
  type Frame,
  type SnapshotNode,
  type WindowPages,
  type WindowSnapshot,
} from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import { isTextEntry } from "../policy/context.js";
import type { TraceSink } from "../trace/models.js";
import type { Target } from "./models.js";
import { pause } from "./pause.js";

/** After a link or Return, how long a load may take to begin (Chrome: about 0.2 s, 2026-12-27). */
const START_GRACE_MS = 1_000;
/**
 * Before a new page commits, Chrome changes only the window title, to the address being
 * opened. A slow site can stay so for a while; a page that changes its own title without
 * loading costs this long.
 */
const PENDING_GRACE_MS = 3_000;
/** The longest the whole wait may take, helper requests included. */
const LOAD_LIMIT_MS = 10_000;
const POLL_MS = 150;
/** No helper request is started with less time left than this; the wait ends instead. */
const MIN_REQUEST_MS = 300;
/** Smaller web areas are strips such as Chrome's New Tab footer, not the page. */
const PAGE_SHARE = 0.25;

/**
 * `loaded`: a load was seen to finish, or a new page area reports it has loaded. `loading`:
 * still loading when the wait ended. `unsettled`: a page change started (another title or
 * page area) but its end could not be confirmed. `none`: nothing to wait for. `readAgain`:
 * whether the caller should read the window once more (not after Stop, Pause or a helper
 * timeout).
 */
export type PageWait = {
  kind: "loaded" | "loading" | "unsettled" | "none";
  waitedMs: number;
  readAgain: boolean;
};

const NO_WAIT: PageWait = { kind: "none", waitedMs: 0, readAgain: false };

type PageState = "unavailable" | "loading" | "complete";

export async function waitForPage(options: {
  helper: HelperProcess;
  target: Target;
  input: ActInput;
  before: WindowSnapshot;
  /** The first read after the input. */
  after: WindowSnapshot;
  signal: AbortSignal;
  isPaused: () => boolean;
  trace: TraceSink | undefined;
}): Promise<PageWait> {
  const { input, before, after, trace } = options;
  if (!showsPage(before)) return NO_WAIT;
  const opening = mayOpenPage(input, before);
  // Typing, caret moves and scrolling pay nothing unless the page already began to change.
  if (!opening && !pageMoved(before, after)) return NO_WAIT;
  const result = await poll(options, opening);
  trace?.({ type: "page.wait", data: { ...result, opening } });
  return result;
}

async function poll(
  options: {
    helper: HelperProcess;
    target: Target;
    before: WindowSnapshot;
    after: WindowSnapshot;
    signal: AbortSignal;
    isPaused: () => boolean;
  },
  opening: boolean,
): Promise<PageWait> {
  const { helper, target, before, after, signal, isPaused } = options;
  const started = performance.now();
  const deadline = started + LOAD_LIMIT_MS;
  // The first read may already show a new page area. One that is only missing is a page on
  // its way at most: it proves no new page, so it never counts as loaded by itself.
  const replaced = showsNewPage(before, after);
  const gone = mainPage(after) === null;
  // A title changed by the first read, or by a probe, hints at a page on its way.
  let titleMoved = after.title !== before.title;
  let sawLoading = false;
  const end = (kind: PageWait["kind"], readAgain = true): PageWait => ({
    kind,
    waitedMs: Math.round(performance.now() - started),
    readAgain,
  });
  /** Ended before a finished load was seen: what the evidence so far supports. */
  const unfinished = (readAgain = true): PageWait =>
    end(sawLoading ? "loading" : titleMoved || replaced || gone ? "unsettled" : "none", readAgain);
  // A function, so each check reads the signal afresh after an await.
  const halted = (): boolean => signal.aborted || isPaused();
  for (;;) {
    // Stop or Pause: no further helper requests, and the caller does not read again.
    if (halted()) return unfinished(false);
    const left = deadline - performance.now();
    if (left < MIN_REQUEST_MS) return unfinished();
    let pages: WindowPages;
    try {
      pages = await helper.pages(target.pid, target.window, left);
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      if (halted()) return unfinished(false);
      // A failed look proves nothing either way. After a timeout the helper is still busy
      // with it, so a read now would only queue behind it.
      const timedOut = error.failure.source === "transport" && error.failure.kind === "timeout";
      return unfinished(!timedOut);
    }
    // Paused while the helper looked: end without a further read.
    if (halted()) return unfinished(false);
    if (pages.windowFound) titleMoved ||= pages.title !== null && pages.title !== before.title;
    const state = pageState(pages, before);
    if (state === "unavailable") return unfinished();
    if (state === "loading") {
      sawLoading = true;
    } else if (sawLoading || replaced) {
      // A load seen to finish, or a new page area that already reports it has loaded.
      return end("loaded");
    } else {
      const grace = titleMoved ? PENDING_GRACE_MS : opening ? START_GRACE_MS : 0;
      if (performance.now() - started >= grace) return unfinished();
    }
    await pause(Math.min(POLL_MS, deadline - performance.now()), signal);
  }
}

/**
 * `complete` only when every page-sized web area says it has loaded. No page area at all
 * is a page on its way. Missing signals, or a walk the helper did not finish, tell nothing.
 */
function pageState(state: WindowPages, before: WindowSnapshot): PageState {
  if (!state.windowFound || !state.complete) return "unavailable";
  if (state.pages.some((page) => page.frame === null)) return "unavailable";
  const pages = state.pages.filter((page) => isPageSized(page.frame, before));
  if (pages.length === 0) return "loading";
  const loading = pages.some(
    (page) =>
      page.loaded === false || page.busy === true || (page.progress !== null && page.progress < 1),
  );
  if (loading) return "loading";
  return pages.every((page) => page.loaded === true) ? "complete" : "unavailable";
}

/** Whether the window showed a web page. */
function showsPage(snapshot: WindowSnapshot): boolean {
  return mainPage(snapshot) !== null;
}

/** A link, or Return in a field (an address bar or a search box), can open a page. */
function mayOpenPage(input: ActInput, before: WindowSnapshot): boolean {
  const target = before.nodes.find((node) => node.id !== null && node.id === input.id);
  if (!target) return false;
  if (input.op === "key") return input.combo === "return" && isTextEntry(target);
  return ["press", "click", "click_point"].includes(input.op) && target.role === "link";
}

/**
 * Whether the read shows a page that was not there before: a page-sized web area with
 * another ID. A missing area or a new title alone may be a page still on its way.
 */
export function showsNewPage(before: WindowSnapshot, after: WindowSnapshot): boolean {
  const shown = mainPage(after);
  if (shown?.id == null) return false;
  // Absent from every web area before: a second pane that grew is not a new page.
  return !before.nodes.some((node) => node.role === "web" && node.id === shown.id);
}

/** The read shows a new page under way or arrived: another title, or another page area. */
function pageMoved(before: WindowSnapshot, after: WindowSnapshot): boolean {
  return after.title !== before.title || mainPage(after)?.id !== mainPage(before)?.id;
}

/** The largest page-sized web area. */
function mainPage(snapshot: WindowSnapshot): SnapshotNode | null {
  let largest: SnapshotNode | null = null;
  for (const node of snapshot.nodes) {
    if (node.role !== "web" || node.dup || !isPageSized(node.frame, snapshot)) continue;
    if (!largest || area(node.frame) > area(largest.frame)) largest = node;
  }
  return largest;
}

function isPageSized(frame: Frame | null, snapshot: WindowSnapshot): boolean {
  const window = snapshot.frame.w * snapshot.frame.h;
  return frame !== null && window > 0 && area(frame) / window >= PAGE_SHARE;
}

function area(frame: Frame | null): number {
  return frame ? frame.w * frame.h : 0;
}
