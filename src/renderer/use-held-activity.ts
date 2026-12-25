import { useEffect, useRef, useState } from "react";

import type { Activity } from "../ui/models.js";

/** Each shown activity stays readable this long before the next one replaces it. */
export const MIN_ACTIVITY_MS = 500;

/** Things Kestrel does to an app. Reading and thinking are background states. */
const STEPS: ReadonlySet<Activity["kind"]> = new Set([
  "opening",
  "switching",
  "clicking",
  "right-clicking",
  "scrolling",
  "hovering",
  "selecting",
  "dragging",
  "playing",
  "moving-window",
  "scripting",
  "reading-menus",
  "menu",
  "typing",
  "key",
  "continuing",
]);

/**
 * Presentation only: the backend state is unchanged and Stop controls read it directly.
 * A step replaces a background state at once and is never skipped by a later background
 * state; "stopping" and the end of activity are shown at once.
 */
export function useHeldActivity(activity: Activity | null): Activity | null {
  const [shown, setShown] = useState(activity);
  const shownAt = useRef(0);
  const pendingStep = useRef<Activity | null>(null);

  useEffect(() => {
    if (activity === null || activity.kind === "stopping") pendingStep.current = null;
    else if (isStep(activity)) pendingStep.current = activity;

    const next = pendingStep.current ?? activity;
    if (sameActivity(next, shown)) {
      pendingStep.current = null;
      return;
    }
    const show = (): void => {
      if (next === pendingStep.current) pendingStep.current = null;
      shownAt.current = performance.now();
      setShown(next);
    };
    const wait = MIN_ACTIVITY_MS - (performance.now() - shownAt.current);
    const interruptsBackground =
      next !== null && isStep(next) && (shown === null || !isStep(shown));
    if (next === null || shown === null || next.kind === "stopping" || interruptsBackground) {
      show();
      return;
    }
    if (wait <= 0) {
      show();
      return;
    }
    const timer = window.setTimeout(show, wait);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activity, shown]);

  return shown;
}

function isStep(activity: Activity): boolean {
  return STEPS.has(activity.kind);
}

/** Each backend push is a new object, so compare contents. */
function sameActivity(left: Activity | null, right: Activity | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
