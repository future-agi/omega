// @vitest-environment jsdom
// A ⋯ menu whose contents change while it is open (a chat menu gaining Subagents, a refusal line read later) is placed again for its
// new size. jsdom lays nothing out: sizes and the size observer are stubbed. Deterministic; not browser evidence.
import { act, useRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useMenuPlace } from "./menu-place.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Placed(): ReactElement {
  const menu = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  useMenuPlace(menu, anchor);
  return <><button type="button" ref={anchor}>⋯</button><div ref={menu} data-testid="menu" /></>;
}

it("re-places the open menu when its size changes", () => {
  const seen: Array<() => void> = [];
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { seen.push(callback); } observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("innerHeight", 600);
  vi.stubGlobal("innerWidth", 800);
  let height = 100;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(160);
  vi.spyOn(HTMLButtonElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 400, bottom: 420, left: 500, right: 520, width: 20, height: 20 } as DOMRect);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Placed />));
  const menu = host.querySelector<HTMLElement>('[data-testid="menu"]')!;
  expect(menu.style.top).toBe("422px");
  height = 250;
  act(() => { for (const callback of seen) callback(); });
  expect(menu.style.top, "too tall for below the ⋯ once it grew: above it").toBe(`${400 - 2 - 250}px`);
});
