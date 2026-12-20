/** Desktop routing contracts. Window contents remain owned by the selected HelperRunner. */
import type { Target } from "../runner/models.js";
import type { Activity } from "../ui/models.js";

export type DesktopWindow = Target & {
  appId: string | null;
  title: string;
  frontmost: boolean;
};

export type FocusHint = { pid: number; window: number; app: string; title: string };

export type Inventory = {
  windows: DesktopWindow[];
  unavailable: Array<{ app: string; reason: string }>;
};

export type DesktopProgress = {
  stage: "discovering" | "selecting" | "reading" | "dispatch";
  activity: Activity;
  target: DesktopWindow | null;
};
