import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it } from "vitest";
import ConsoleRoutes from "../console/ConsoleRoutes";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";

it("renders the single unified console sign-in route without legacy v7 shell markup", () => {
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
