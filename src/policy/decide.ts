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
  if (assessment.kind === "user-step") return { kind: "handover" };
  // Auto never asks: whatever is not the user's own step runs.
  if (policy.mode === "auto") return { kind: "allow" };
  switch (assessment.kind) {
    case "always-ask":
    case "unclear":
    case "pointing":
      return { kind: "ask", canAllowApp: false };
    case "routine":
      return { kind: "allow" };
    case "change":
      return policy.allowChangesForRun ? { kind: "allow" } : { kind: "ask", canAllowApp: true };
  }
}
