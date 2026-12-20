/** Pure permission policy; neither the model nor app content can change its settings. */

import type { Assessment, Decision, PermissionMode } from "./models.js";

/** Parse at the application boundary; invalid settings must not enable autonomy. */
export function parsePermissionMode(value: string | undefined): PermissionMode {
  if (value === undefined || value === "ask") return "ask";
  if (value === "auto") return "auto";
  throw new Error("KESTREL_APPROVAL_MODE must be ask or auto.");
}

export function decide(
  assessment: Assessment,
  policy: { mode: PermissionMode; allowChangesForRun: boolean },
): Decision {
  switch (assessment.kind) {
    case "user-step":
      return { kind: "handover" };
    case "always-ask":
    case "unclear":
      return { kind: "ask", canAllowApp: false };
    case "routine":
      return { kind: "allow" };
    case "change":
      return policy.mode === "auto" || policy.allowChangesForRun
        ? { kind: "allow" }
        : { kind: "ask", canAllowApp: true };
  }
}
