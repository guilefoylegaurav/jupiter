import { useCallback, useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";

import type { KestrelBridge, SurfaceSize } from "../ui/models.js";

export const SURFACE_MORPH_SECONDS = 0.26;
const BOUNDS_RELEASE_DELAY_MS = SURFACE_MORPH_SECONDS * 1000 + 100;

/** A presentation handshake: native bounds grow first and shrink after the morph. */
export function useSurface(bridge: KestrelBridge, desired: SurfaceSize) {
  const [size, setSize] = useState<SurfaceSize>("compact");
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const ready = useRef(false);
  const reduced = useReducedMotion();

  const settled = useCallback(() => {
    if (!ready.current) return;
    void bridge
      .layout({ size: desired, stage: "settled", transition: sequence.current })
      .catch(() => {
        setError("Could not resize the overlay.");
      });
  }, [bridge, desired]);

  useEffect(() => {
    let alive = true;
    const transition = ++sequence.current;
    ready.current = false;
    void bridge.layout({ size: desired, stage: "prepare", transition }).then(
      () => {
        if (!alive) return;
        ready.current = true;
        setError(null);
        setSize(desired);
      },
      () => {
        if (alive) setError("Could not expand the overlay.");
      },
    );
    return () => {
      alive = false;
    };
  }, [bridge, desired]);

  useEffect(() => {
    if (size !== desired) return;
    // Release after the known morph duration, not an older animation's completion event.
    const timer = window.setTimeout(settled, reduced ? 0 : BOUNDS_RELEASE_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [desired, reduced, settled, size]);

  useEffect(() => {
    let last: boolean | null = null;
    const update = (interactive: boolean): void => {
      if (interactive === last) return;
      last = interactive;
      void bridge.setInteractive(interactive).catch(() => {
        setError("Overlay hit handling failed.");
      });
    };
    const move = (event: MouseEvent): void => {
      const element = document.elementFromPoint(event.clientX, event.clientY);
      update(Boolean(element?.closest("[data-hit]")));
    };
    const leave = (): void => {
      update(false);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseleave", leave);
    return () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseleave", leave);
    };
  }, [bridge]);

  return { size, reduced, error };
}
