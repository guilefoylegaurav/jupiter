/** Moving the window off the user's screen and back, and which windows have to be returned. */
import type { ActInput, ActResult, WindowSnapshot } from "../helper/models.js";
import type { RunState } from "./run-state.js";

export type PlaceInput = Extract<ActInput, { op: "lane" | "unlane" | "hand_over" }>;

export function isPlacing(input: ActInput): input is PlaceInput {
  return input.op === "lane" || input.op === "unlane" || input.op === "hand_over";
}

/** Records where the window is after an input that was sent, or may have been, and says so. */
export function recordPlace(
  run: RunState,
  input: PlaceInput,
  before: WindowSnapshot,
  result: ActResult,
): { text: string; moved: boolean } {
  const { pid, window, session } = before;
  const after = result.kind === "sent" ? result.after : null;
  const moved =
    after !== null && (before.frame.x !== after.frame.x || before.frame.y !== after.frame.y);
  if (input.op !== "lane") {
    // Unless it surely went out, the end of the run still has to return the window.
    if (result.kind === "sent") run.aside.delete(window);
    const where =
      input.op === "unlane"
        ? "The window is on the user's screen."
        : "The window is on the user's screen for them to take over.";
    return { text: moved ? where : `${where} It did not have to move.`, moved };
  }
  // Without a read it may have moved; returning a window that never left does nothing.
  if (moved || after === null) run.aside.set(window, { pid, session });
  if (moved) {
    return {
      text: "The window is now off the user's screen. Your tools still act on it there. It goes back when the run ends.",
      moved,
    };
  }
  const text = run.aside.has(window)
    ? "The window is off the user's screen."
    : "This window did not move: it is still on the user's screen.";
  return { text, moved };
}
