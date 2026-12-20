import type { KestrelBridge } from "../ui/models.js";

declare global {
  interface Window {
    kestrel?: KestrelBridge;
  }
}
