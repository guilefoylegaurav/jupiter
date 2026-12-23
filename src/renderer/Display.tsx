import {
  ArrowUpRightIcon,
  CheckIcon,
  ShieldCheckIcon,
  SquareIcon,
  WarningIcon,
} from "@phosphor-icons/react";

import { Fragment, type RefObject } from "react";

import type { UiView } from "../ui/models.js";
import type { Send } from "./Composer.js";
import { HeardLine } from "./Listening.js";
import { approvalHeading, concernText, contentNote, visible } from "./wording.js";

type Decision = Extract<UiView, { kind: "approval" }>;
type Result = Extract<UiView, { kind: "result" }>;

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
  const showsText = request.step.kind === "type" || request.contents.length > 0;
  const answer = (choice: "yes" | "no" | "app"): void => {
    void send({ type: "approve", runId: view.runId, approvalId: view.approvalId, choice });
  };
  return (
    <div className="panel-body decision">
      {!showsText && (
        <div className="state-symbol">
          <ShieldCheckIcon size={25} weight="duotone" />
        </div>
      )}
      <h1>{approvalHeading(request.step)}</h1>
      <p className="target-caption">
        {visible(request.app)} <span>·</span> {visible(request.window) || "Current window"}
      </p>
      <div className="decision-body">
        {request.step.kind === "type" && (
          <blockquote className="decision-text">{visible(request.step.text)}</blockquote>
        )}
        {request.contents.map((content, index) => (
          <Fragment key={index}>
            <blockquote className="decision-text">
              {visible(content.text)}
              {content.clipped && "…"}
            </blockquote>
            {contentNote(content) && <p className="decision-draft">{contentNote(content)}</p>}
          </Fragment>
        ))}
        {request.where.length > 0 && (
          <p className="decision-where">{request.where.map(visible).join(" · ")}</p>
        )}
        <p className="decision-concern">{concernText(request)}</p>
      </div>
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
