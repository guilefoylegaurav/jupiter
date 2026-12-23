import { ArrowUpIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";

/** The labelled text box with Send, shared by a new command and a paused run. */
export function CommandField({
  label,
  placeholder,
  sendLabel,
  value,
  disabled = false,
  canSend,
  onChange,
  onSubmit,
}: {
  label: string;
  placeholder: string;
  sendLabel: string;
  value: string;
  disabled?: boolean;
  canSend: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!disabled) field.current?.focus({ preventScroll: true });
  }, [disabled]);

  return (
    <div className="command-field">
      <label htmlFor="command">{label}</label>
      <div className="command-area">
        <textarea
          id="command"
          ref={field}
          value={value}
          disabled={disabled}
          maxLength={8000}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
        <div className="command-tools">
          <span className="key-hint">
            ↵ Send <span>·</span> ⇧↵ New line
          </span>
          <button type="submit" className="send-button" disabled={!canSend} aria-label={sendLabel}>
            <ArrowUpIcon size={18} weight="bold" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
