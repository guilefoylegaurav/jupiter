import { useRef, useState, type RefObject } from "react";

import type { Answer, UiView } from "../ui/models.js";
import { CommandField } from "./CommandField.js";
import type { Send } from "./Composer.js";
import { HeardLine } from "./Listening.js";

type Asked = Extract<UiView, { kind: "question" }>;

/**
 * The agent's question. Answering, picking an option, or skipping lets the run carry on.
 * With the microphone on the answer is spoken, so there is no text box.
 */
export function Question({
  view,
  error,
  send,
  voice,
}: {
  view: Asked;
  error: string | null;
  send: Send;
  voice: { level: RefObject<number>; still: boolean } | null;
}) {
  const [draft, setDraft] = useState("");
  const submitting = useRef(false);
  const { runId, questionId, question } = view;
  const canSend = draft.trim() !== "";

  const reply = async (answer: Answer): Promise<void> => {
    if (submitting.current) return;
    submitting.current = true;
    await send({ type: "answer", runId, questionId, answer });
    submitting.current = false;
  };
  const submit = (): void => {
    if (canSend) void reply({ kind: "answered", text: draft });
  };

  return (
    <form
      className="composer panel-body"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {voice ? (
        <div className="command-field">
          <p className="question-message">{question.message}</p>
          <HeardLine
            heard={view.heard}
            level={voice.level}
            still={voice.still}
            prompt="Say your answer, “skip” or “stop”"
          />
        </div>
      ) : (
        <CommandField
          label={question.message}
          placeholder="Type your answer…"
          sendLabel="Send answer"
          value={draft}
          canSend={canSend}
          onChange={setDraft}
          onSubmit={submit}
        />
      )}
      {question.options.length > 0 && (
        <div className="question-options" role="group" aria-label="Suggested answers">
          {question.options.map((option) => (
            <button
              key={option}
              type="button"
              className="secondary-button question-option"
              title={option}
              onClick={() => void reply({ kind: "answered", text: option })}
            >
              {option}
            </button>
          ))}
        </div>
      )}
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
          title="Let Kestrel choose and tell you what it chose"
          onClick={() => void reply({ kind: "skipped" })}
        >
          Skip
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
