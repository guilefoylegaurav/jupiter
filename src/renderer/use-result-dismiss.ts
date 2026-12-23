import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";

/** Results are transient; reading one (pointer over it) restarts the time once it leaves. */
const RESULT_DISMISS_MS = 15_000;

export function useResultDismiss(showing: boolean, dismiss: () => void) {
  const [reading, setReading] = useState(false);

  useEffect(() => {
    if (!showing) setReading(false);
  }, [showing]);

  useEffect(() => {
    if (!showing || reading) return;
    const timer = window.setTimeout(dismiss, RESULT_DISMISS_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [dismiss, reading, showing]);

  return {
    /** Only real movement counts: a result can open under a pointer left where the bubble was. */
    onPointerMove: (event: ReactPointerEvent): void => {
      if (showing && (event.movementX !== 0 || event.movementY !== 0)) setReading(true);
    },
    onPointerLeave: (): void => {
      setReading(false);
    },
  };
}
