import { ArrowClockwiseIcon, ShieldCheckIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";

import type { UiCommand, UiState } from "../ui/models.js";
import { CommandField } from "./CommandField.js";
import { voiceStatus } from "./wording.js";

export type Send = (command: UiCommand) => Promise<void>;

export function Composer({
  state,
  initialDraft,
  error,
  send,
}: {
  state: UiState;
  initialDraft: string;
  error: string | null;
  send: Send;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const submitting = useRef(false);
  const issue =
    error ??
    state.issue?.message ??
    (!state.modelConfigured
      ? "Add GOOGLE_GENERATIVE_AI_API_KEY to .env and restart Jupiter."
      : null);
  const canSend = Boolean(
    draft.trim() && state.desktopReady && state.modelConfigured && !state.preparingContext,
  );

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
          {state.issue.kind !== "notice" && (
            <button
              type="button"
              className="secondary-button request-access"
              disabled={state.preparingContext}
              onClick={() => void send({ type: "retry-access" })}
            >
              <ArrowClockwiseIcon size={14} />
              Retry desktop access
            </button>
          )}
        </div>
      )}
      <CommandField
        label="What would you like to do?"
        placeholder="Describe a task for Jupiter…"
        sendLabel="Send command"
        value={draft}
        canSend={canSend}
        onChange={setDraft}
        onSubmit={() => void submit()}
      />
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
      {state.microphoneIssue && (
        <p className="capture-status" role="status">
          {voiceStatus(state)}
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
          “Hey Jupiter” is heard on this Mac; your requests and replies are sent to Google.
          <br />
          Every new run starts with fresh context.
        </p>
        <span className="text-mode">TEXT</span>
      </div>
    </form>
  );
}
