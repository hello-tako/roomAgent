import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./shared/tokens.css";

import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { reportBackgroundError } from "./shared/ui";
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
const surface: Promise<{ default: ComponentType }> =
  import.meta.env.VITE_SURFACE === "landing" ? import("./LandingApp") : import("./ConsoleApp");

const rootEl = document.getElementById("root");
if (rootEl) {
  void surface.then(({ default: Surface }) => {
    createRoot(rootEl).render(
      <StrictMode>
        <Surface />
      </StrictMode>,
    );
  });
}
