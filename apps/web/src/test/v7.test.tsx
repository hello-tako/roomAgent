import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it } from "vitest";
import ConsoleRoutes from "../console/ConsoleRoutes";
import { V7_UI } from "../shared/constants";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";

it("keeps the classic console sign-in route when V7 is not enabled", () => {
  expect(V7_UI).toBe(false);
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={["/login"]}>
      <I18nProvider>
        <ToastProvider>
          <ConsoleRoutes />
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  expect(html).toContain("k-mesh-bg");
  expect(html).toContain("/app/signup");
  expect(html).not.toContain('class="v7"');
});
