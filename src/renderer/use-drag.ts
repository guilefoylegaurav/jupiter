import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

import type { DragRequest, JupiterBridge } from "../ui/models.js";

/** A press that travels less than this is still a click. */
const DRAG_THRESHOLD_PX = 4;

/**
 * Moves the overlay from a control that must also stay clickable; a native drag region would
 * swallow its clicks. Main reads the cursor and owns the position; this only reports the gesture.
 */
export function useDrag(bridge: JupiterBridge) {
  const dragged = useRef(false);
  const release = useRef<(() => void) | null>(null);

  useEffect(() => () => release.current?.(), []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>): void => {
      dragged.current = false;
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      if (event.button !== 0 || (button && button !== event.currentTarget)) return;
      const surface = event.currentTarget.closest(".surface")?.getBoundingClientRect();
      if (!surface) return;
      release.current?.();

      const from = { x: event.screenX, y: event.screenY };
      const report = (request: DragRequest): void => {
        // A lost move only leaves the overlay where it was.
        void bridge.drag(request).catch((error: unknown) => {
          console.error("Could not move the overlay:", error);
        });
      };
      report({ stage: "start", surface: { width: surface.width, height: surface.height } });
      const move = (next: PointerEvent): void => {
        const distance = Math.hypot(next.screenX - from.x, next.screenY - from.y);
        if (!dragged.current && distance < DRAG_THRESHOLD_PX) return;
        dragged.current = true;
        report({ stage: "move" });
      };
      const end = (): void => {
        release.current = null;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        report({ stage: "end" });
      };
      release.current = end;
      // On the window, so the gesture survives the pressed control being replaced.
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    },
    [bridge],
  );

  /** True for the click that ends a drag. */
  const wasDragged = useCallback((): boolean => dragged.current, []);

  return { onPointerDown, wasDragged };
}
