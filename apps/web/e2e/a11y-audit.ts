import { expect, type Page } from "@playwright/test";

export type A11yImpact = "critical" | "serious";

export interface A11yViolation {
  rule: string;
  impact: A11yImpact;
  message: string;
  selector?: string;
}

export interface A11yAuditReport {
  url: string;
  violations: A11yViolation[];
  seriousOrCritical: A11yViolation[];
}

/**
 * Deterministic DOM + computed-style WCAG 2.2 AA accessibility auditor.
 * Checks critical and serious structural, labeling, ARIA reference, focus,
 * duplicate ID, and non-collapsed control target invariants without requiring
 * external packages.
 */
export async function runA11yAudit(page: Page): Promise<A11yAuditReport> {
  const result = await page.evaluate(() => {
    const violations: Array<{
      rule: string;
      impact: "critical" | "serious";
      message: string;
      selector?: string;
    }> = [];

    const describeElement = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : "";
      const role = el.getAttribute("role");
      const rolePart = role ? `[role="${role}"]` : "";
      const cls =
        typeof el.className === "string" && el.className.trim()
          ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
          : "";
      return `${tag}${id}${rolePart}${cls}`;
    };

    const isHiddenInSubtree = (el: Element): boolean => {
      let cur: Element | null = el;
      while (cur) {
        if (cur.hasAttribute("hidden")) return true;
        if ((cur as HTMLElement).inert) return true;
        const tag = cur.tagName;
        if (
          tag === "TEMPLATE" ||
          tag === "DATALIST" ||
          tag === "SCRIPT" ||
          tag === "STYLE" ||
          tag === "NOSCRIPT"
        ) {
          return true;
        }
        const cs = window.getComputedStyle(cur);
        if (cs.display === "none") return true;
        cur = cur.parentElement;
      }
      const selfStyle = window.getComputedStyle(el);
      return selfStyle.visibility === "hidden" || selfStyle.visibility === "collapse";
    };

    const isVisibleBox = (el: Element): boolean => {
      if (isHiddenInSubtree(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const isAriaHidden = (el: Element): boolean => {
      return el.closest('[aria-hidden="true"]') !== null;
    };

    const collectVisibleAccessibleText = (node: Node, excludeEl?: Element): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.textContent ?? "";
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const el = node as Element;
      if (excludeEl && el === excludeEl) return "";
      if (el.getAttribute("aria-hidden") === "true") return "";
      if (isHiddenInSubtree(el)) return "";

      const ariaLabel = el.getAttribute("aria-label")?.trim();
      if (ariaLabel) return ` ${ariaLabel} `;

      if (el.tagName === "IMG") {
        const alt = el.getAttribute("alt")?.trim();
        return alt ? ` ${alt} ` : "";
      }

      let acc = "";
      for (const child of Array.from(el.childNodes)) {
        acc += collectVisibleAccessibleText(child, excludeEl);
      }
      return acc;
    };

    const resolveIdRefListText = (attrValue: string | null): string => {
      if (!attrValue || !attrValue.trim()) return "";
      const parts: string[] = [];
      for (const id of attrValue.trim().split(/\s+/)) {
        const target = document.getElementById(id);
        if (target) {
          const text = (target.textContent ?? "").trim();
          if (text) parts.push(text);
        }
      }
      return parts.join(" ").trim();
    };

    const getAccessibleName = (el: Element): string => {
      const labelledByText = resolveIdRefListText(el.getAttribute("aria-labelledby"));
      if (labelledByText) return labelledByText;

      const ariaLabel = el.getAttribute("aria-label")?.trim();
      if (ariaLabel) return ariaLabel;

      const tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        const control = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        const labels = control.labels ? Array.from(control.labels) : [];
        const labelText = labels
          .map((lbl) => collectVisibleAccessibleText(lbl, el).trim())
          .filter(Boolean)
          .join(" ")
          .trim();
        if (labelText) return labelText;

        const wrappingLabel = el.closest("label");
        if (wrappingLabel) {
          const text = collectVisibleAccessibleText(wrappingLabel, el).trim();
          if (text) return text;
        }

        if (el.id) {
          const explicitLabel = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (explicitLabel) {
            const text = collectVisibleAccessibleText(explicitLabel, el).trim();
            if (text) return text;
          }
        }

        if (tag === "INPUT") {
          const input = el as HTMLInputElement;
          const type = input.type.toLowerCase();
          if (type === "submit" || type === "button" || type === "reset") {
            const value = input.value.trim();
            if (value) return value;
          }
          if (type === "image") {
            const alt = input.getAttribute("alt")?.trim();
            if (alt) return alt;
          }
        }
      } else {
        const text = collectVisibleAccessibleText(el).replace(/\s+/g, " ").trim();
        if (text) return text;
      }

      const title = el.getAttribute("title")?.trim();
      if (title) return title;

      return "";
    };

    // 1. Document <html lang> present and non-empty
    const lang = document.documentElement.getAttribute("lang")?.trim() ?? "";
    if (!lang) {
      violations.push({
        rule: "html-has-lang",
        impact: "serious",
        message: "Document <html> element must have a non-empty lang attribute.",
        selector: "html",
      });
    }

    // 2. Main landmark (<main> or [role="main"]) present and visible
    const mains = Array.from(document.querySelectorAll('main, [role="main"]'));
    const hasVisibleMain = mains.some((el) => !isAriaHidden(el) && isVisibleBox(el));
    if (!hasVisibleMain) {
      violations.push({
        rule: "landmark-one-main",
        impact: "serious",
        message: 'Page must have a visible main landmark (<main> or [role="main"]).',
      });
    }

    // 3. Heading structure (<h1> present and visible)
    const h1s = Array.from(document.querySelectorAll('h1, [role="heading"][aria-level="1"]'));
    const hasVisibleH1 = h1s.some(
      (el) =>
        !isAriaHidden(el) &&
        isVisibleBox(el) &&
        (el.textContent ?? "").replace(/\s+/g, " ").trim().length > 0,
    );
    if (!hasVisibleH1) {
      violations.push({
        rule: "page-has-heading-one",
        impact: "serious",
        message: "Page must have a visible <h1> heading with non-empty text.",
      });
    }

    // 4. Every visible <img> without aria-hidden="true" has alt attribute (alt="" allowed)
    for (const img of Array.from(document.querySelectorAll("img"))) {
      if (isAriaHidden(img) || isHiddenInSubtree(img)) continue;
      if (!img.hasAttribute("alt")) {
        violations.push({
          rule: "image-alt",
          impact: "critical",
          message: 'Visible <img> without aria-hidden="true" must have an alt attribute.',
          selector: describeElement(img),
        });
      }
    }

    // 5. Accessible name & 9. non-collapsed touch target check on visible interactive controls
    const controls = Array.from(
      document.querySelectorAll(
        'button, a[href], input, textarea, select, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="menuitem"]',
      ),
    ).filter((el) => {
      if (el.tagName === "INPUT" && (el as HTMLInputElement).type.toLowerCase() === "hidden") {
        return false;
      }
      return !isHiddenInSubtree(el) && !isAriaHidden(el);
    });

    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        violations.push({
          rule: "target-size-non-collapsed",
          impact: "serious",
          message: `Visible interactive control is collapsed (${Math.round(rect.width)}x${Math.round(rect.height)}).`,
          selector: describeElement(control),
        });
      }

      const name = getAccessibleName(control);
      if (!name) {
        violations.push({
          rule: "interactive-accessible-name",
          impact: "critical",
          message: `Visible <${control.tagName.toLowerCase()}> has no accessible name.`,
          selector: describeElement(control),
        });
      }
    }

    // 6. Every non-empty aria-labelledby / aria-describedby target ID exists in DOM
    for (const el of Array.from(
      document.querySelectorAll("[aria-labelledby], [aria-describedby]"),
    )) {
      for (const attr of ["aria-labelledby", "aria-describedby"] as const) {
        const raw = el.getAttribute(attr);
        if (!raw || !raw.trim()) continue;
        for (const targetId of raw.trim().split(/\s+/)) {
          if (!document.getElementById(targetId)) {
            violations.push({
              rule: "aria-valid-reference",
              impact: "critical",
              message: `${attr} references missing DOM id "${targetId}".`,
              selector: describeElement(el),
            });
          }
        }
      }
    }

    // 7. No positive tabindex > 0
    for (const el of Array.from(document.querySelectorAll("[tabindex]"))) {
      const raw = el.getAttribute("tabindex") ?? "";
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        violations.push({
          rule: "tabindex-no-positive",
          impact: "serious",
          message: `Element must not use positive tabindex="${raw}".`,
          selector: describeElement(el),
        });
      }
    }

    // 8. No duplicate element id attributes
    const seenIds = new Map<string, number>();
    for (const el of Array.from(document.querySelectorAll("[id]"))) {
      const id = el.getAttribute("id");
      if (!id) continue;
      seenIds.set(id, (seenIds.get(id) ?? 0) + 1);
    }
    for (const [id, count] of seenIds) {
      if (count > 1) {
        violations.push({
          rule: "duplicate-id",
          impact: "serious",
          message: `Duplicate element id="${id}" found ${count} times in DOM.`,
          selector: `#${id}`,
        });
      }
    }

    return {
      url: window.location.href,
      violations,
    };
  });

  const seriousOrCritical = result.violations.filter(
    (v) => v.impact === "critical" || v.impact === "serious",
  );
  return {
    url: result.url,
    violations: result.violations,
    seriousOrCritical,
  };
}

/**
 * Runs the WCAG 2.2 AA accessibility audit and fails the Playwright test
 * immediately if any critical or serious violation is detected.
 */
export async function auditPageA11y(page: Page, contextLabel?: string): Promise<A11yAuditReport> {
  const report = await runA11yAudit(page);
  expect(
    report.seriousOrCritical,
    `WCAG 2.2 AA audit failed${contextLabel ? ` (${contextLabel})` : ""} at ${report.url}`,
  ).toEqual([]);
  return report;
}
