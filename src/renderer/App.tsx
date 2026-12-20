import { CaretUpIcon, DotsSixIcon, SquareIcon, XIcon } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useEffect, useState } from "react";

import type { KestrelBridge, SurfaceSize, UiState } from "../ui/models.js";
import { Composer } from "./Composer.js";
import { ApprovalDisplay, ResultDisplay } from "./Display.js";
import { useBackend } from "./use-backend.js";
import { useHeldActivity } from "./use-held-activity.js";
import { SURFACE_MORPH_SECONDS, useSurface } from "./use-surface.js";
import { activityText, namesItsApp, visible } from "./wording.js";

/** Routine short successes can recede; decisions, errors, and uncertainty never time out. */
const SUCCESS_DISMISS_MS = 12_000;

export function App({ bridge }: { bridge: KestrelBridge }) {
  const { state, error, send } = useBackend(bridge);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const engaged = hovered || focused;
  const desired: SurfaceSize =
    !state || state.view.kind === "rest"
      ? "compact"
      : state.view.kind === "acting"
        ? "acting"
        : state.view.kind === "input"
          ? "input"
          : "expanded";
  const surface = useSurface(bridge, desired);
  const activity = useHeldActivity(state?.view.kind === "acting" ? state.view.activity : null);

  useEffect(() => {
    setFocused(Boolean(document.activeElement?.closest(".surface")));
  }, [state?.view.kind]);

  useEffect(() => {
    const view = state?.view;
    if (
      view?.kind !== "result" ||
      view.outcome !== "success" ||
      engaged ||
      view.message.length > 220
    )
      return;
    const timer = window.setTimeout(() => void send({ type: "collapse" }), SUCCESS_DISMISS_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [engaged, send, state?.view]);

  if (!state) return null;
  const { view } = state;
  const expanded = surface.size === "expanded" || surface.size === "input";
  const active = view.kind === "acting" || view.kind === "approval";
  const stop = (): void => {
    if (active) void send({ type: "stop", runId: view.runId });
  };
  const issue = error ?? surface.error;
  const stopping = view.kind === "acting" && view.activity.kind === "stopping";
  const status = activity ? activityText(activity) : "";
  const app =
    view.kind === "acting" && activity && !namesItsApp(activity) ? view.target?.app : undefined;
  const statusApp = app === undefined ? null : visible(app);

  return (
    <main
      className={`overlay ${expanded ? "is-expanded" : ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (active) stop();
        else void send({ type: "collapse" });
      }}
    >
      <div className="drag-handle" data-hit title="Drag Kestrel" aria-hidden="true">
        <DotsSixIcon size={17} />
      </div>
      {view.kind === "acting" && (
        <div className="acting-status" data-hit>
          {statusApp && <span className="acting-app">{statusApp}</span>}
          <span role="status" aria-live="polite">
            {status}
          </span>
        </div>
      )}
      {view.kind === "acting" && (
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
      <motion.section
        layout
        data-hit
        className={`surface ${expanded ? "panel" : "orb"} ${view.kind === "acting" ? "is-acting" : ""}`}
        style={{
          width: expanded ? "min(380px, calc(100vw - 40px))" : 56,
          height: expanded
            ? surface.size === "input"
              ? "min(316px, calc(100vh - 48px))"
              : "min(396px, calc(100vh - 48px))"
            : 56,
          borderRadius: expanded ? 22 : 28,
        }}
        transition={
          surface.reduced
            ? { duration: 0 }
            : {
                layout: { duration: SURFACE_MORPH_SECONDS, ease: [0.2, 0.8, 0.2, 1] },
              }
        }
        onMouseEnter={() => {
          setHovered(true);
        }}
        onMouseLeave={() => {
          setHovered(false);
        }}
        onFocusCapture={() => {
          setFocused(true);
        }}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
      >
        {!expanded && (
          <>
            <ContextRing state={state} />
            <button
              className="orb-button"
              disabled={active}
              onClick={() => void send({ type: "open" })}
              aria-label="Open Kestrel command input"
              title={
                view.kind === "acting"
                  ? [statusApp, status].filter(Boolean).join(" · ")
                  : "Kestrel · Click to give a command · Context usage unavailable"
              }
            >
              {view.kind === "acting" ? (
                <span className="activity-orbit">
                  <span />
                  <CaretUpIcon size={23} weight="bold" />
                </span>
              ) : (
                <CaretUpIcon size={26} weight="bold" />
              )}
            </button>
          </>
        )}
        {expanded && (
          <motion.div
            className="panel-content"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: surface.reduced ? 0 : 0.15, delay: surface.reduced ? 0 : 0.08 }}
          >
            <header className="panel-header">
              <div className="wordmark">
                <CaretUpIcon size={18} weight="bold" />
                <span>kestrel</span>
              </div>
              {view.kind !== "input" && (
                <span className="header-caption">
                  {view.kind === "approval"
                    ? "Your permission"
                    : view.kind === "acting"
                      ? "Working"
                      : "Run complete"}
                </span>
              )}
              <button
                className="icon-button"
                title={
                  active ? "Stop run" : view.kind === "input" ? "Cancel input" : "Collapse Kestrel"
                }
                aria-label={
                  active ? "Stop run" : view.kind === "input" ? "Cancel input" : "Collapse Kestrel"
                }
                onClick={active ? stop : () => void send({ type: "collapse" })}
              >
                <XIcon size={15} />
              </button>
            </header>
            {view.kind === "input" && <Composer state={state} error={issue} send={send} />}
            {view.kind === "approval" && <ApprovalDisplay view={view} send={send} />}
            {view.kind === "result" && <ResultDisplay view={view} send={send} />}
            <footer className="panel-footer">
              <div
                className="context-bar"
                role="img"
                aria-label={contextLabel(state)}
                title={contextLabel(state)}
              />
            </footer>
            {issue && view.kind !== "input" && (
              <p className="panel-error" role="alert">
                {issue}
              </p>
            )}
          </motion.div>
        )}
      </motion.section>
      {issue && !expanded && (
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
