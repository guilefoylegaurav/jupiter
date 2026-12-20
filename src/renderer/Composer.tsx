import { ArrowClockwiseIcon, ArrowUpIcon, ShieldCheckIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";

import type { UiCommand, UiState } from "../ui/models.js";

export type Send = (command: UiCommand) => Promise<void>;

export function Composer({
  state,
  error,
  send,
}: {
  state: UiState;
  error: string | null;
  send: Send;
}) {
  const [draft, setDraft] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const issue =
    error ??
    state.issue?.message ??
    (!state.modelConfigured
      ? "Add GOOGLE_GENERATIVE_AI_API_KEY to .env and restart Kestrel."
      : null);
  const canSend = Boolean(
    draft.trim() && state.desktopReady && state.modelConfigured && !state.preparingContext,
  );

  useEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, []);

  const submit = async (): Promise<void> => {
    if (!canSend || submitting.current) return;
    submitting.current = true;
    await send({ type: "submit", text: draft });
    submitting.current = false;
  };

  return (
    <form
      className="composer panel-body"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {state.issue && (
        <div className="setup-issue">
          <p className="inline-error" role="alert">
            {issue}
          </p>
          {state.issue.kind === "permission" && (
            <button
              type="button"
              className="secondary-button request-access"
              disabled={state.preparingContext}
              onClick={() => void send({ type: "request-access" })}
            >
              <ShieldCheckIcon size={14} />
              Request macOS access
            </button>
          )}
          <button
            type="button"
            className="secondary-button request-access"
            disabled={state.preparingContext}
            onClick={() => void send({ type: "retry-access" })}
          >
            <ArrowClockwiseIcon size={14} />
            Retry desktop access
          </button>
        </div>
      )}
      <div className="command-field">
        <label htmlFor="command">What would you like to do?</label>
        <div className="command-area">
          <textarea
            id="command"
            ref={field}
            value={draft}
            maxLength={8000}
            placeholder="Describe a task for Kestrel…"
            spellCheck={false}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <div className="command-tools">
            <span className="key-hint">
              ↵ Send <span>·</span> ⇧↵ New line
            </span>
            <button
              type="submit"
              className="send-button"
              disabled={!canSend}
              aria-label="Send command"
            >
              <ArrowUpIcon size={18} weight="bold" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
      {issue && !state.issue && (
        <p className="inline-error" role="alert">
          {issue}
        </p>
      )}
      {state.preparingContext && (
        <p className="capture-status" role="status">
          Preparing desktop context…
        </p>
      )}
      {!issue && !state.preparingContext && (
        <p className="permission-note">
          <ShieldCheckIcon size={13} /> Routine actions run automatically; approvals follow your
          mode.
        </p>
      )}
      <div className="composer-bottom">
        <p className="privacy-note">
          App/window titles and relevant content are sent to Google.
          <br />
          Every new run starts with fresh context.
        </p>
        <span className="text-mode">TEXT</span>
      </div>
    </form>
  );
}
