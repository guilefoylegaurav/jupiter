import {
  ArrowUpRightIcon,
  CheckIcon,
  ShieldCheckIcon,
  SquareIcon,
  WarningIcon,
} from "@phosphor-icons/react";

import { Fragment, type RefObject } from "react";

import type { ApprovalRequest, ApprovalStep, UiView } from "../ui/models.js";
import type { Send } from "./Composer.js";
import { HeardLine } from "./Listening.js";
import { approvalHeading, concernText, contentNote, lengthNote, visible } from "./wording.js";

type Decision = Extract<UiView, { kind: "approval" }>;
type Result = Extract<UiView, { kind: "result" }>;

/** Such an approval gets a taller card. */
export function hasTextToReview(request: ApprovalRequest): boolean {
  return (
    ["type", "replace", "drag", "timeline", "script"].includes(request.step.kind) ||
    request.contents.length > 0
  );
}

export function ApprovalDisplay({
  view,
  send,
  voice,
}: {
  view: Decision;
  send: Send;
  voice: { level: RefObject<number>; still: boolean } | null;
}) {
  const { request } = view;
  // Text to check needs the room more than the symbol does.
  const showsText = hasTextToReview(request);
  const answer = (choice: "yes" | "no" | "app"): void => {
    void send({ type: "approve", runId: view.runId, approvalId: view.approvalId, choice });
  };
  return (
    <div className={`panel-body decision ${showsText ? "has-text" : ""}`}>
      {!showsText && (
        <div className="state-symbol">
          <ShieldCheckIcon size={25} weight="duotone" />
        </div>
      )}
      <h1>{approvalHeading(request.step)}</h1>
      <p className="target-caption">
        {request.step.kind === "script" ? (
          "Not limited to this window: it can act on any app it names"
        ) : (
          <>
            {visible(request.app)} <span>·</span> {visible(request.window) || "Current window"}
          </>
        )}
      </p>
      {/* Keyed so that a new request is always read from its start. */}
      <div className="decision-body" key={view.approvalId}>
        {request.where.length > 0 && (
          <p className="decision-where">{request.where.map(visible).join(" · ")}</p>
        )}
        <StepText step={request.step} />
        <Contents request={request} />
      </div>
      <p className="decision-concern">{concernText(request)}</p>
      <div className="decision-actions">
        <button
          className="secondary-button"
          onClick={() => {
            answer("no");
          }}
        >
          Deny
        </button>
        <button
          className="secondary-button"
          title="Send nothing and give a new instruction"
          onClick={() => void send({ type: "pause", runId: view.runId })}
        >
          Change something
        </button>
        <button
          className="primary-button"
          onClick={() => {
            answer("yes");
          }}
        >
          Allow once
        </button>
      </div>
      {!request.oneTimeOnly && (
        <button
          className="allow-run"
          onClick={() => {
            answer("app");
          }}
        >
          Allow this app’s detected changes for this run <ArrowUpRightIcon size={13} />
        </button>
      )}
      {voice ? (
        <HeardLine
          heard={view.heard}
          level={voice.level}
          still={voice.still}
          prompt="Say “allow” or “deny”, or what to change"
        />
      ) : (
        <p className="decision-note">Waiting for your choice. Nothing is approved automatically.</p>
      )}
    </div>
  );
}

/** Exactly what would be typed, played or run. */
function StepText({ step }: { step: ApprovalStep }) {
  switch (step.kind) {
    case "type":
      return <blockquote className="decision-text">{visible(step.text)}</blockquote>;
    case "replace":
      return (
        <>
          <p className="decision-label">New text</p>
          {step.text === "" ? (
            <p className="decision-draft">None. The field will be left empty.</p>
          ) : (
            <blockquote className="decision-text">{visible(step.text)}</blockquote>
          )}
        </>
      );
    case "timeline":
    case "script":
      return (
        <>
          <p className="decision-label">{lengthNote(step)}</p>
          <blockquote className="decision-text decision-code">
            {visible(step.kind === "script" ? step.source : step.events.join("\n"))}
          </blockquote>
        </>
      );
    default:
      return null;
  }
}

/** Text already in the window: what approving would send or, for a replacement, lose. */
function Contents({ request: { step, contents } }: { request: ApprovalRequest }) {
  const replaces = step.kind === "replace";
  return (
    <>
      {replaces && <p className="decision-label">In the field now, will be lost</p>}
      {replaces && contents.length === 0 && (
        <p className="decision-draft">Jupiter can’t show this field’s current text here.</p>
      )}
      {contents.map((content, index) => {
        const note = contentNote(content, step);
        return (
          <Fragment key={index}>
            <blockquote className="decision-text">
              {visible(content.text)}
              {content.clipped && "…"}
            </blockquote>
            {note && <p className="decision-draft">{note}</p>}
          </Fragment>
        );
      })}
    </>
  );
}

const HEADINGS = {
  success: "Done.",
  partial: "Partly complete.",
  failed: "Couldn’t finish.",
  stopped: "Stopped.",
  uncertain: "Delivery uncertain.",
} as const;

export function ResultDisplay({ view, send }: { view: Result; send: Send }) {
  const Icon =
    view.outcome === "success" ? CheckIcon : view.outcome === "stopped" ? SquareIcon : WarningIcon;
  return (
    <div className={`panel-body result result-${view.outcome}`}>
      <div className="result-heading">
        <div className="state-symbol">
          <Icon size={18} weight={view.outcome === "stopped" ? "fill" : "regular"} />
        </div>
        <h1>{HEADINGS[view.outcome]}</h1>
        {view.target && <p className="target-caption">{visible(view.target.app)}</p>}
      </div>
      <div className="result-message" role="status">
        {visible(view.message)}
      </div>
      <div className="result-actions">
        <button className="primary-button" onClick={() => void send({ type: "new-run" })}>
          New run <ArrowUpRightIcon size={14} />
        </button>
        <button className="text-button" onClick={() => void send({ type: "collapse" })}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
