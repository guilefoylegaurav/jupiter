import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";

import type { Send } from "./Composer.js";

/** Results are transient; reading one (pointer over it) restarts the time once it leaves. */
const RESULT_DISMISS_MS = 15_000;

/**
 * `runId` names the result showing, or is null. The dismissal names it too, so one that
 * arrives after speech replaced the result does nothing.
 */
export function useResultDismiss(runId: string | null, send: Send) {
  const [reading, setReading] = useState(false);
  const showing = runId !== null;

  useEffect(() => {
    if (!showing) setReading(false);
  }, [showing]);

  useEffect(() => {
    if (runId === null || reading) return;
    const timer = window.setTimeout(() => void send({ type: "dismiss", runId }), RESULT_DISMISS_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [runId, reading, send]);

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
