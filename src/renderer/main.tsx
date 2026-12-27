import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.js";
import { closeAfterRendererFailure, RendererBoundary } from "./RendererBoundary.js";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root.");

const bridge = window.jupiter;
if (bridge) {
  window.addEventListener("error", () => {
    closeAfterRendererFailure(bridge);
  });
  window.addEventListener("unhandledrejection", () => {
    closeAfterRendererFailure(bridge);
  });
}

createRoot(root).render(
  <StrictMode>
    {bridge ? (
      <RendererBoundary bridge={bridge}>
        <App bridge={bridge} />
      </RendererBoundary>
    ) : (
      <div className="bridge-notice">
        <strong>Jupiter runs in Electron.</strong>
        <p>Use npm run ui to open the floating assistant.</p>
      </div>
    )}
  </StrictMode>,
);
