import type { ReactNode } from "react";
import { BrowserRouter } from "react-router-dom";
import { I18nProvider } from "./shared/i18n";
import { ThemeProvider } from "./shared/theme";
import { MotionProvider } from "./shared/motion";
import { ErrorBoundary, ToastProvider } from "./shared/ui";

/** Providers shared by both surfaces (landing and console). */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <I18nProvider>
          <MotionProvider>
            <ToastProvider>
              <BrowserRouter>{children}</BrowserRouter>
            </ToastProvider>
          </MotionProvider>
        </I18nProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
