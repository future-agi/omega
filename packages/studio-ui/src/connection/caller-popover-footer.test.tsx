// @vitest-environment jsdom
// The caller popover fits the window below the chip, and its footer (Use a different key, Sign out, Close) is pinned under a body that
// scrolls on its own, so the footer never needs scrolling however long the lists are. Deterministic component rendering: jsdom does no
// layout, so this checks the structure and the box the layout needs (the window height and the popover's top are stubbed); the browser
// check is e2e/caller-popover-footer-r6.spec.ts.
import type { StudioCaller } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallerPopover } from "./CallerPopover.js";
import { forgetRefusals } from "./refusals-seen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });

describe("the caller popover's footer is pinned and the popover fits the window", () => {
  it("puts Use a different key, Sign out and Close in a footer outside the scrolling body, in a popover no taller than the window below its top", () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 54, bottom: 54, left: 0, right: 0, width: 0, height: 0, x: 0, y: 54, toJSON: () => ({}) } as DOMRect);
    const viewer: StudioCaller = { name: "Sam Rivera", kind: "user", id: "sam", may: [] };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<CallerPopover caller={viewer} capabilities={["runs", "threads", "presets", "prices"]} close={() => undefined} signOut={() => undefined} />));
    const popover = host.querySelector<HTMLElement>('[data-testid="caller-popover"]')!;
    const body = popover.querySelector<HTMLElement>('[data-testid="caller-popover-body"]');
    const footer = popover.querySelector<HTMLElement>('[data-testid="caller-popover-footer"]');
    expect(body, "a scrolling body").not.toBeNull();
    expect(footer, "a footer").not.toBeNull();
    // The footer is the popover's own child after the body, not inside it: the body scrolls, the footer stays.
    expect(body!.contains(footer!)).toBe(false);
    expect([...popover.children].at(-1)).toBe(footer);
    expect([...footer!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Use a different key", "Sign out", "Close"]);
    // The lists are in the body.
    expect(body!.querySelector('[data-testid="caller-refused"]')).not.toBeNull();
    // A column the window's height below the popover's top (900 - 54 - 8 px of margin), which does not scroll itself; the body does.
    expect(popover.style.display).toBe("flex");
    expect(popover.style.flexDirection).toBe("column");
    expect(popover.style.maxHeight).toBe("838px");
    expect(popover.style.overflow).toBe("hidden");
    expect(body!.style.overflowY).toBe("auto");
    expect(parseFloat(body!.style.minHeight)).toBe(0);
    expect(footer!.style.flex).toMatch(/^0 0/);
  });
});
