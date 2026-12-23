import { PlayIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";

import type { UiView } from "../ui/models.js";
import { CommandField } from "./CommandField.js";
import type { Send } from "./Composer.js";

type Paused = Extract<UiView, { kind: "paused" }>;

/** Change the task, carry on with it, or stop. Nothing runs until one of them is chosen. */
export function PausedRun({
  view,
  error,
  send,
}: {
  view: Paused;
  error: string | null;
  send: Send;
}) {
  const [draft, setDraft] = useState("");
  const submitting = useRef(false);
  const { runId, ready } = view;
  const canSend = ready && draft.trim() !== "";

  const steer = async (text: string | null): Promise<void> => {
    if (!ready || submitting.current) return;
    submitting.current = true;
    await send({ type: "steer", runId, text });
    submitting.current = false;
  };
  const submit = (): void => {
    if (canSend) void steer(draft);
  };

  return (
    <form
      className="composer panel-body"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <CommandField
        label="What should change?"
        placeholder={ready ? "Give a new instruction…" : "Finishing the current step…"}
        sendLabel="Send new instruction"
        value={draft}
        disabled={!ready}
        canSend={canSend}
        onChange={setDraft}
        onSubmit={submit}
      />
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <p className="paused-task" title={view.request}>
        Task: {view.request}
      </p>
      <div className="paused-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={!ready}
          title="Carry on with the same task"
          onClick={() => void steer(null)}
        >
          <PlayIcon size={12} weight="fill" /> Resume
        </button>
        <button
          type="button"
          className="text-button"
          onClick={() => void send({ type: "stop", runId })}
        >
          Stop
        </button>
      </div>
    </form>
  );
}
