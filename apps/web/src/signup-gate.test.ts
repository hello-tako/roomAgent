import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it } from "vitest";
import { AuthPages, type AuthView } from "./pages/AuthPages";
for (const view of ["signup", "forgot-password", "login"] as AuthView[]) {
  it(`hides disabled self-service links on ${view}`, () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/" + view] },
        createElement(AuthPages, { view, sessionExpired: false, onSignedIn: () => undefined }),
      ),
    );
    expect(html).not.toMatch(/href="\/(signup|forgot-password)"/);
    if (view !== "login") {
      expect(html).toContain("Hiện chỉ dùng theo lời mời");
      expect(html).toContain('href="/login"');
    }
  });
}
