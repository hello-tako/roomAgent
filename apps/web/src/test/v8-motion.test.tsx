import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mountHost } from "./react-host";
import { duration, motionVariants, useReducedMotion } from "../shared/motion/tokens";

afterEach(() => vi.unstubAllGlobals());
it("uses only a short fade with no stagger or translation for reduced motion", () => {
  const variants = motionVariants(true);
  expect(variants.fadeUp.hidden).toEqual({ opacity: 0, y: 0 });
  expect(variants.scaleIn.hidden).toEqual({ opacity: 0, scale: 1 });
  expect(variants.slidePanel.hidden).toEqual({ opacity: 0, x: 0 });
  expect(variants.stagger.visible).toEqual({ transition: { staggerChildren: 0 } });
  expect(variants.fadeUp.visible).toMatchObject({ transition: { duration: duration.fast } });
});
it("reacts to reduced motion before paint and when the preference changes", async () => {
  const { container, root } = mountHost();
  const media = Object.assign(new EventTarget(), { matches: true });
  Object.assign(window, { matchMedia: () => media });
  function Probe() {
    return <span>{String(useReducedMotion())}</span>;
  }
  await act(async () => root.render(<Probe />));
  expect(container.text()).toBe("true");
  await act(async () => {
    media.matches = false;
    media.dispatchEvent(new Event("change"));
  });
  expect(container.text()).toBe("false");
  await act(async () => root.unmount());
});

it("renders no thinking or Lottie animation for offline console presence", async () => {
  const { AgentState } = await import("../shared/motion/AgentState");
  const { container, root } = mountHost();
  await act(async () => root.render(<AgentState state="offline" label="Offline" />));
  expect(container.text()).toContain("Offline");
  expect(container.text()).not.toContain("thinking");
  expect(container.all().some((n) => n.attributes.class?.includes("v8-state-art"))).toBe(false);
  await act(async () => root.unmount());
});
