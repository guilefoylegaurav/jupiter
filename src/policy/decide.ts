/**
 * Approval policy. Pure: it decides, and the action runner asks the user. Ask mode is the
 * default and the only mode so far; per-app Allow/Block rules and Auto mode come later.
 */

export type Decision = "allow" | "ask";

/** Every input asks, unless the user allowed this app for the rest of the run. */
export function decide(app: string, allowedForRun: ReadonlySet<string>): Decision {
  return allowedForRun.has(app) ? "allow" : "ask";
}
