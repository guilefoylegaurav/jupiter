/** Observed effects are separate from the user's permission to perform them. */
import type { SnapshotNode } from "../helper/models.js";

/** One run's explicit allowances, keyed by application identity rather than active window. */
export type RunPermissions = { allowChanges: Set<string> };

export type LocalContext = {
  target: SnapshotNode;
  ancestors: SnapshotNode[];
  nearby: SnapshotNode[];
};

export type PermissionMode = "ask" | "auto";

export type Assessment =
  | { kind: "routine"; reason: string }
  | {
      kind: "change";
      effect: "submit" | "delete" | "upload" | "replace";
      reason: string;
    }
  /**
   * Pointer input at a bare position where nothing listed is recognised, like a stroke on a
   * canvas. Ask asks each time.
   */
  | { kind: "pointing"; reason: string }
  | { kind: "user-step" | "always-ask" | "unclear"; reason: string };

export type Decision =
  { kind: "allow" } | { kind: "ask"; canAllowApp: boolean } | { kind: "handover" };
