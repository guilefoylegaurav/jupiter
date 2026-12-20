import {
  ArrowUpRightIcon,
  CheckIcon,
  ShieldCheckIcon,
  SquareIcon,
  WarningIcon,
} from "@phosphor-icons/react";

import type { UiView } from "../ui/models.js";
import type { Send } from "./Composer.js";

type Decision = Extract<UiView, { kind: "approval" }>;
type Result = Extract<UiView, { kind: "result" }>;

export function ApprovalDisplay({ view, send }: { view: Decision; send: Send }) {
  const answer = (choice: "yes" | "no" | "app"): void => {
    void send({ type: "approve", runId: view.runId, approvalId: view.approvalId, choice });
  };
  return (
    <div className="panel-body decision">
      <div className="state-symbol">
        <ShieldCheckIcon size={25} weight="duotone" />
      </div>
      <h1>May I do this?</h1>
      <p className="target-caption">
        {view.target.app} <span>·</span> {view.target.title || "Current window"}
      </p>
      <div className="decision-question">{view.question}</div>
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
          className="primary-button"
          onClick={() => {
            answer("yes");
          }}
        >
          Allow once
        </button>
      </div>
      {view.canAllowApp && (
        <button
          className="allow-run"
          onClick={() => {
            answer("app");
          }}
        >
          Allow this app’s detected changes for this run <ArrowUpRightIcon size={13} />
        </button>
      )}
      <p className="decision-note">Waiting for your choice. Nothing is approved automatically.</p>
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
      <div className="state-symbol">
        <Icon size={25} weight={view.outcome === "stopped" ? "fill" : "regular"} />
      </div>
      <h1>{HEADINGS[view.outcome]}</h1>
      <p className="target-caption">{view.target?.app ?? "Kestrel"}</p>
      <div className="result-message" role="status">
        {view.message}
      </div>
      <div className="result-actions">
        <button className="primary-button" onClick={() => void send({ type: "new-run" })}>
          New run <ArrowUpRightIcon size={14} />
        </button>
        <button className="text-button" onClick={() => void send({ type: "collapse" })}>
          Dismiss
        </button>
      </div>
      <p className="decision-note">New run clears history, not changes made in the app.</p>
    </div>
  );
}
