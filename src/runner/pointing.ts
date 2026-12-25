/** Positions in the model's latest picture, turned into window points. Pure. */
import type { Parsed } from "../agent/tools.js";
import type { PictureGuard, PointInput, WindowPicture, WindowSnapshot } from "../helper/models.js";
import { itemsAt } from "../policy/context.js";
import type { PointAction, Position } from "./action.js";
import { WHEEL_CHANGES, pageLines } from "./input.js";

/** Positions run from 0 to this across and down a picture. */
const FULL = 1000;
/** Stop cannot interrupt a timeline once it plays. */
const MAX_TIMELINE_MS = 20_000;
const EVENT_POINT = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/;
/** Meant as a position, unlike a key such as `cmd+,`. */
const POINT_LIKE = /^[^,]+,[^,]+$/;

export function preparePoint(
  action: PointAction,
  picture: WindowPicture | null,
  current: WindowSnapshot,
): Parsed<PointInput> {
  if (action.tool === "timeline") return prepareTimeline(action.events, picture);
  if (picture === null)
    return fail("Positions come from a picture of this window: call see first.");
  const guard = guardOf(picture);
  if (action.tool === "drag") {
    const from = toWindow(picture, action.from);
    const to = toWindow(picture, action.to);
    return ok({ op: "drag", id: null, from, to, ...guard });
  }
  const [x, y] = toWindow(picture, action);
  if (action.tool === "hover_at") return ok({ op: "hover", id: null, x, y, ...guard });
  if (action.tool === "click_at") {
    const { button, count } = action;
    return ok({ op: "click_at", id: null, x, y, button, count, ...guard });
  }
  const items = itemsAt(current, x, y);
  if (items.some((item) => WHEEL_CHANGES.has(item.role))) {
    return fail("Scrolling over this control could change it. Scroll the area around it.");
  }
  const lines = pageLines(current, items[0] ?? null, action.direction);
  return ok({ op: "scroll_at", id: null, x, y, ...lines, repeat: action.pages, ...guard });
}

function prepareTimeline(events: string[], picture: WindowPicture | null): Parsed<PointInput> {
  if (Math.max(...events.map(endOf)) > MAX_TIMELINE_MS) {
    return fail(`A timeline may last at most ${String(MAX_TIMELINE_MS / 1000)} seconds.`);
  }
  const lines = events.map((line) => line.trim().split(/\s+/));
  const points = lines.flat().filter((word) => POINT_LIKE.test(word));
  if (points.length === 0) {
    return ok({ op: "timeline", id: null, events: lines.map((words) => words.join(" ")) });
  }
  if (picture === null)
    return fail("Positions come from a picture of this window: call see first.");
  // Left as written, one of these would be played as window points.
  const wrong = points.find((word) => eventPosition(word) === null);
  if (wrong !== undefined) {
    return fail(`${JSON.stringify(wrong)} is not a position X,Y with both from 0 to 1000.`);
  }
  const converted = lines.map((words) =>
    words
      .map((word) => {
        const at = eventPosition(word);
        if (at === null) return word;
        return toWindow(picture, at)
          .map((n) => n.toFixed(1))
          .join(",");
      })
      .join(" "),
  );
  return ok({ op: "timeline", id: null, events: converted, ...guardOf(picture) });
}

function eventPosition(word: string): Position | null {
  const match = EVENT_POINT.exec(word);
  if (!match) return null;
  const at = { x: Number(match[1]), y: Number(match[2]) };
  return at.x <= FULL && at.y <= FULL ? at : null;
}

/** When the line's last event plays; anything unreadable is left for the helper to refuse. */
function endOf(line: string): number {
  const [start, verb, amount, ...rest] = line.trim().split(/\s+/);
  const number = (word: string | undefined): number => {
    const value = Number.parseFloat(word ?? "");
    return Number.isFinite(value) ? value : 0;
  };
  if (verb === "glide" || verb === "stroke") return number(start) + number(amount);
  if (verb === "keys") return number(start) + number(amount) * rest.length;
  if (verb === "tap") return number(start) + Math.max(...rest.map(number), 0);
  return number(start);
}

function toWindow(picture: WindowPicture, at: Position): [number, number] {
  const { x, y, w, h } = picture.region;
  // The far edge itself is already outside the window.
  return [
    x + Math.min((at.x / FULL) * w, Math.max(w - 1, 0)),
    y + Math.min((at.y / FULL) * h, Math.max(h - 1, 0)),
  ];
}

function guardOf(picture: WindowPicture): PictureGuard {
  return { picture: picture.id, expect_size: [picture.size.w, picture.size.h] };
}

function ok(value: PointInput): Parsed<PointInput> {
  return { ok: true, value };
}

function fail(message: string): Parsed<never> {
  return { ok: false, message };
}
