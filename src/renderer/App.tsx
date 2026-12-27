import { PauseIcon, SquareIcon, XIcon } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useCallback } from "react";

import type { JupiterBridge, SurfaceSize, UiState } from "../ui/models.js";
import { Composer } from "./Composer.js";
import { ApprovalDisplay, ResultDisplay, hasTextToReview } from "./Display.js";
import { ListeningStatus, SpokenPause, Wave } from "./Listening.js";
import { PausedRun } from "./PausedRun.js";
import { Planet } from "./Planet.js";
import { Question } from "./Question.js";
import { useBackend } from "./use-backend.js";
import { useDrag } from "./use-drag.js";
import { useHeldActivity } from "./use-held-activity.js";
import { useMicrophone } from "./use-microphone.js";
import { useResultDismiss } from "./use-result-dismiss.js";
import { SURFACE_MORPH_SECONDS, useSurface } from "./use-surface.js";
import { activityText, namesItsApp, visible, voiceStatus } from "./wording.js";

/** A result is as tall as its text, up to the shared maximum; the others are fixed. */
const PANEL_HEIGHT: Partial<Record<SurfaceSize, string>> = {
  input: "min(316px, calc(100vh - 48px))",
  expanded: "min(396px, calc(100vh - 48px))",
  review: "min(560px, calc(100vh - 48px))",
  result: "auto",
};

export function App({ bridge }: { bridge: JupiterBridge }) {
  const { state, error, send } = useBackend(bridge);
  const desired: SurfaceSize =
    !state || state.view.kind === "rest"
      ? // A message beside the bubble needs the wider window.
        error || state?.voiceIssue
        ? "acting"
        : "compact"
      : state.view.kind === "approval" || state.view.kind === "question"
        ? state.view.kind === "approval" && hasTextToReview(state.view.request)
          ? "review"
          : "expanded"
        : state.view.kind === "paused"
          ? // With the microphone on, the pause is spoken to, not typed into.
            state.microphone === "on"
            ? "acting"
            : "input"
          : state.view.kind === "listening"
            ? "acting"
            : state.view.kind;
  const surface = useSurface(bridge, desired);
  const activity = useHeldActivity(state?.view.kind === "acting" ? state.view.activity : null);

  const collapse = useCallback(() => void send({ type: "collapse" }), [send]);
  const reading = useResultDismiss(state?.view.kind === "result" ? state.view.runId : null, send);
  const microphoneFailed = useCallback(() => void send({ type: "microphone-failed" }), [send]);
  const level = useMicrophone(bridge, state?.microphone === "on", microphoneFailed);
  const drag = useDrag(bridge);

  if (!state) return null;
  const { view } = state;
  const expanded = surface.size !== "compact" && surface.size !== "acting";
  const active = view.kind === "acting" || view.kind === "approval";
  const stop = (): void => {
    if (active) void send({ type: "stop", runId: view.runId });
  };
  const issue = error ?? surface.error ?? state.voiceIssue;
  const listening = view.kind === "listening";
  const spokenPause = view.kind === "paused" && !expanded;
  // The bubble shows the wave whenever what is said is taken without the wake word.
  const hearing = listening || spokenPause;
  const heardEnded =
    (listening && view.ended) || (view.kind === "paused" && view.heard?.ended === true);
  const voice = state.microphone === "on" ? { level, still: surface.reduced === true } : null;
  const stopping = view.kind === "acting" && view.activity.kind === "stopping";
  const status = activity ? activityText(activity) : "";
  // Thinking shows no status text, like the bubble; an error takes the status text's place.
  const thinking = view.kind === "acting" && activity?.kind === "thinking";
  const showsStatus = status !== "" && !thinking && !issue;
  const app =
    view.kind === "acting" && activity && !namesItsApp(activity) ? view.target?.app : undefined;
  const statusApp = app === undefined ? null : visible(app);

  return (
    <main
      className={`overlay at-${surface.corner.x} at-${surface.corner.y}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // While paused or asked, one key must neither end the run nor answer for the user.
        if (view.kind === "paused" || view.kind === "question") return;
        if (active) stop();
        else collapse();
      }}
    >
      {view.kind === "acting" && !expanded && (
        <div
          className={`acting-status ${showsStatus ? "" : "sr-only"}`}
          data-hit={showsStatus || undefined}
          title={[statusApp, status].filter(Boolean).join(" · ")}
        >
          {statusApp && <span className="acting-app">{statusApp}</span>}
          <span className="acting-step" role="status" aria-live="polite">
            {status}
          </span>
        </div>
      )}
      {view.kind === "acting" && !expanded && (
        <button
          className="orb-stop"
          data-hit
          onClick={stop}
          disabled={stopping}
          aria-label={stopping ? "Stopping run" : "Stop run"}
          title="Stop run"
        >
          <SquareIcon size={12} weight="fill" />
        </button>
      )}
      {view.kind === "acting" && !expanded && (
        <button
          className="orb-stop orb-pause"
          data-hit
          onClick={() => void send({ type: "pause", runId: view.runId })}
          disabled={!view.canPause}
          aria-label="Pause run"
          title="Pause and change instructions"
        >
          <PauseIcon size={13} weight="fill" />
        </button>
      )}
      {listening && !expanded && <ListeningStatus view={view} onCancel={collapse} />}
      {view.kind === "paused" && !expanded && <SpokenPause view={view} issue={issue} send={send} />}
      <motion.section
        layout
        // Changing corner moves the window too, so only a change of shape is animated.
        layoutDependency={surface.size}
        data-hit
        className={
          expanded
            ? "surface panel"
            : `surface orb planet-orb ${view.kind === "acting" ? "is-acting" : ""}`
        }
        style={{
          width: expanded ? "min(380px, calc(100vw - 40px))" : 56,
          height: expanded ? PANEL_HEIGHT[surface.size] : 56,
          maxHeight: "min(560px, calc(100vh - 48px))",
          borderRadius: expanded ? 22 : 28,
        }}
        transition={
          surface.reduced
            ? { duration: 0 }
            : {
                layout: { duration: SURFACE_MORPH_SECONDS, ease: [0.2, 0.8, 0.2, 1] },
              }
        }
        {...reading}
      >
        {!expanded && (
          <>
            <ContextRing state={state} />
            {(view.kind === "acting" || heardEnded) && <span className="activity-arc" />}
            <button
              className="orb-button"
              aria-disabled={active || hearing}
              onPointerDown={drag.onPointerDown}
              onClick={() => {
                if (!active && !hearing && !drag.wasDragged()) void send({ type: "open" });
              }}
              aria-label={
                hearing
                  ? "Jupiter is listening"
                  : `Open Jupiter command input. ${voiceStatus(state)}`
              }
              title={
                view.kind === "acting"
                  ? [statusApp, status].filter(Boolean).join(" · ")
                  : hearing
                    ? "Listening"
                    : `Jupiter · Click to give a command, drag to move · ${voiceStatus(state)} · Context usage unavailable`
              }
            >
              {hearing ? (
                <Wave level={level} still={surface.reduced === true || heardEnded} />
              ) : (
                <Planet
                  mode={view.kind === "acting" ? "acting" : "rest"}
                  still={surface.reduced === true}
                  size={38}
                />
              )}
            </button>
          </>
        )}
        {expanded && (
          <motion.div
            className={`panel-content ${view.kind === "result" ? "fits-text" : ""}`}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: surface.reduced ? 0 : 0.15, delay: surface.reduced ? 0 : 0.08 }}
          >
            <header
              className="panel-header"
              onPointerDown={drag.onPointerDown}
              onMouseDown={(event) => {
                // Moving the panel must not take the caret out of the command field.
                event.preventDefault();
              }}
            >
              <div className="wordmark">
                <Planet mode="rest" still={surface.reduced === true} size={18} />
                <span>jupiter</span>
              </div>
              {view.kind !== "input" && (
                <span className="header-caption" role="status">
                  {view.kind === "question"
                    ? "Question for you"
                    : view.kind === "paused"
                      ? view.ready
                        ? "Paused"
                        : "Pausing…"
                      : view.kind === "approval"
                        ? "Your permission"
                        : view.kind === "acting"
                          ? "Working"
                          : "Run complete"}
                </span>
              )}
              {view.kind !== "paused" && view.kind !== "question" && (
                <button
                  className="icon-button"
                  title={
                    active
                      ? "Stop run"
                      : view.kind === "input"
                        ? "Cancel input"
                        : "Collapse Jupiter"
                  }
                  aria-label={
                    active
                      ? "Stop run"
                      : view.kind === "input"
                        ? "Cancel input"
                        : "Collapse Jupiter"
                  }
                  onClick={active ? stop : collapse}
                >
                  <XIcon size={15} />
                </button>
              )}
            </header>
            {view.kind === "input" && (
              <Composer state={state} initialDraft={view.draft} error={issue} send={send} />
            )}
            {view.kind === "paused" && <PausedRun view={view} error={issue} send={send} />}
            {view.kind === "question" && (
              <Question key={view.questionId} view={view} error={issue} send={send} voice={voice} />
            )}
            {view.kind === "approval" && <ApprovalDisplay view={view} send={send} voice={voice} />}
            {view.kind === "result" && <ResultDisplay view={view} send={send} />}
            <footer className="panel-footer">
              <div
                className="context-bar"
                role="img"
                aria-label={contextLabel(state)}
                title={contextLabel(state)}
              />
            </footer>
            {issue &&
              view.kind !== "input" &&
              view.kind !== "paused" &&
              view.kind !== "question" && (
                <p className="panel-error" role="alert">
                  {issue}
                </p>
              )}
          </motion.div>
        )}
      </motion.section>
      {issue && !expanded && !hearing && (
        <p className="compact-error" data-hit role="alert">
          {issue}
        </p>
      )}
    </main>
  );
}

function ContextRing({ state }: { state: UiState }) {
  const label = contextLabel(state);
  return (
    <svg className="context-ring" viewBox="0 0 70 70" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx="35" cy="35" r="32" fill="none" strokeWidth="1.5" />
    </svg>
  );
}

function contextLabel(state: UiState): string {
  return state.inputTokens === null
    ? "Context usage unavailable"
    : `${state.inputTokens.toLocaleString()} input tokens reported. Context percentage unavailable.`;
}
