/** Desktop routing contracts. Window contents remain owned by the selected HelperRunner. */
import type { Target } from "../runner/models.js";
import type { Activity } from "../ui/models.js";

export type DesktopWindow = Target & {
  appId: string | null;
  title: string;
  frontmost: boolean;
  /** Listed so the model knows the app has a window; minimized windows cannot be selected. */
  minimized: boolean;
};

export type FocusHint = { pid: number; window: number; app: string; title: string };

export type Inventory = {
  windows: DesktopWindow[];
  unavailable: Array<{ app: string; reason: string }>;
};

export type DesktopProgress = {
  stage: "discovering" | "opening" | "selecting" | "reading" | "dispatch";
  activity: Activity;
  target: DesktopWindow | null;
};
