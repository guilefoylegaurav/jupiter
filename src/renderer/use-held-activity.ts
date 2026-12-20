import { useEffect, useRef, useState } from "react";

import type { Activity } from "../ui/models.js";

/** Each shown activity stays readable this long; quicker changes skip to the latest. */
export const MIN_ACTIVITY_MS = 500;

/**
 * Presentation only: the backend state is unchanged and Stop controls read it directly.
 * "stopping" and the end of activity are shown at once.
 */
export function useHeldActivity(activity: Activity | null): Activity | null {
  const [shown, setShown] = useState(activity);
  const shownAt = useRef(0);

  useEffect(() => {
    if (sameActivity(activity, shown)) return;
    const show = (): void => {
      shownAt.current = performance.now();
      setShown(activity);
    };
    const wait = MIN_ACTIVITY_MS - (performance.now() - shownAt.current);
    if (activity === null || shown === null || activity.kind === "stopping" || wait <= 0) {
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

/** Each backend push is a new object, so compare contents. */
function sameActivity(left: Activity | null, right: Activity | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
