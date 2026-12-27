import type { JupiterBridge } from "../ui/models.js";

declare global {
  interface Window {
    jupiter?: JupiterBridge;
  }
}
