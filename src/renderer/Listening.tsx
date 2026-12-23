import {
  MicrophoneIcon,
  MicrophoneSlashIcon,
  PlayIcon,
  SquareIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, type RefObject } from "react";

import type { Heard, UiState, UiView } from "../ui/models.js";
import type { Send } from "./Composer.js";

type ListeningView = Extract<UiView, { kind: "listening" }>;
type PausedView = Extract<UiView, { kind: "paused" }>;

/** Each bar's share of the loudness, so the wave is tallest in the middle. */
const BARS = [0.45, 0.75, 1, 0.75, 0.45];
const QUIET_SCALE = 0.16;
/** How much of the previous frame's height is kept, so the bars do not flicker. */
const SMOOTHING = 0.75;

/** Drawn from the microphone itself: silence is flat. */
export function Wave({ level, still }: { level: RefObject<number>; still: boolean }) {
  const wave = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (still) return;
    let shown = 0;
    let frame = 0;
    const draw = (): void => {
      shown = shown * SMOOTHING + level.current * (1 - SMOOTHING);
      BARS.forEach((share, index) => {
        const bar = wave.current?.children[index];
        if (bar instanceof HTMLElement) {
          bar.style.transform = `scaleY(${String(Math.max(QUIET_SCALE, share * shown))})`;
        }
      });
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [level, still]);

  return (
    <span className="wave" ref={wave} aria-hidden="true">
      {BARS.map((share, index) => (
        <span key={index} style={{ transform: `scaleY(${String(share * 0.6)})` }} />
      ))}
    </span>
  );
}

/** What has been heard so far, beside the bubble, with a way out. */
export function ListeningStatus({ view, onCancel }: { view: ListeningView; onCancel: () => void }) {
  return (
    <>
      <div className="acting-status listening-status" data-hit>
        <span className="acting-app" role="status">
          {view.ended ? "Starting…" : "Listening…"}
        </span>
        {view.transcript && (
          // The newest words stay visible when the text is longer than the box.
          <span className="listening-text">
            <span>{view.transcript}</span>
          </span>
        )}
      </div>
      <button
        className="orb-stop"
        data-hit
        onClick={onCancel}
        aria-label="Cancel listening"
        title="Cancel"
      >
        <XIcon size={13} weight="bold" />
      </button>
    </>
  );
}

/** A run paused while the microphone is on: what is heard steers it; no text box. */
export function SpokenPause({
  view,
  issue,
  send,
}: {
  view: PausedView;
  issue: string | null;
  send: Send;
}) {
  const { heard } = view;
  const caption = heard?.ended
    ? "Got it…"
    : view.spoken
      ? "Listening · Say nothing to carry on"
      : "Paused · Say what should change";
  return (
    <>
      <div className="acting-status listening-status paused-listening" data-hit>
        <span className="acting-app" role="status">
          {caption}
        </span>
        <span className="listening-text">
          <span>{heard?.transcript || `Task: ${view.request}`}</span>
        </span>
        {issue && (
          <span className="listening-issue" role="alert">
            {issue}
          </span>
        )}
      </div>
      <button
        className="orb-stop"
        data-hit
        onClick={() => void send({ type: "stop", runId: view.runId })}
        aria-label="Stop run"
        title="Stop run · or say “stop”"
      >
        <SquareIcon size={12} weight="fill" />
      </button>
      <button
        className="orb-stop orb-pause"
        data-hit
        disabled={!view.ready || heard?.ended === true}
        onClick={() => void send({ type: "steer", runId: view.runId, text: null })}
        aria-label="Resume run"
        title="Carry on with the same task · or say “continue”"
      >
        <PlayIcon size={12} weight="fill" />
      </button>
    </>
  );
}

/** On a card, in place of the text box: what is being heard, or what can be said. */
export function HeardLine({
  heard,
  level,
  still,
  prompt,
}: {
  heard: Heard | null;
  level: RefObject<number>;
  still: boolean;
  prompt: string;
}) {
  return (
    <div className={`heard-line ${heard?.transcript ? "has-words" : ""}`} role="status">
      <Wave level={level} still={still || heard?.ended === true} />
      <span>{heard?.transcript || prompt}</span>
    </div>
  );
}

export function MicrophoneButton({
  microphone,
  className,
  send,
}: {
  microphone: UiState["microphone"];
  className: string;
  send: Send;
}) {
  const on = microphone === "on";
  const Icon = on ? MicrophoneIcon : MicrophoneSlashIcon;
  return (
    <button
      type="button"
      className={`${className} microphone ${on ? "is-on" : ""}`}
      disabled={microphone === "starting"}
      aria-pressed={on}
      aria-label={on ? "Turn microphone off" : "Turn microphone on"}
      title={
        on
          ? "Microphone on · Say “Hey Jupiter” · Click to turn off"
          : "Microphone off · Click, then say “Hey Jupiter” and your request, which is sent to Google"
      }
      onClick={() => void send({ type: "microphone", on: !on })}
    >
      <Icon size={13} weight={on ? "fill" : "regular"} />
    </button>
  );
}
