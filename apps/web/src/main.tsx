import "./shared/tokens.css";

import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { reportBackgroundError } from "./shared/error-bus";
import { guardDomAgainstTranslation } from "./shared/dom-guard";

// Browser page translation (Safari, Chrome) rewraps text nodes; keep React's commits safe.
guardDomAgainstTranslation();

// A failed background request must surface as a message, never as an uncaught error.
window.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  console.error("Unhandled request error", event.reason);
  reportBackgroundError(event.reason);
});

// Each build ships one surface; the other import is dropped at build time.
const surface: Promise<{
  default: ComponentType;
  preloadInitialLocale?: () => Promise<void>;
}> = import.meta.env.VITE_SURFACE === "landing" ? import("./LandingApp") : import("./ConsoleApp");

const rootEl = document.getElementById("root");
if (rootEl) {
  void surface.then(async ({ default: Surface, preloadInitialLocale }) => {
    if (preloadInitialLocale) {
      await preloadInitialLocale().catch(() => undefined);
    }
    createRoot(rootEl).render(
      <StrictMode>
        <Surface />
      </StrictMode>,
    );
  });
}
