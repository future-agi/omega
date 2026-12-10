// @vitest-environment jsdom
// Home's first ask box ("Ask Router…") takes the focus as the cards appear (after signing in too) only with a mouse
// and keyboard. On a touch screen it stays put: focusing a text box there opens the on-screen keyboard over the page.
import { act, useRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHomeKeys } from "./useHomeKeys.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Cards(): ReactElement {
  const root = useRef<HTMLElement>(null), cards = useRef<(HTMLElement | null)[]>([]);
  useHomeKeys(root, cards, true);
  return <main ref={root}>
    <article tabIndex={-1} ref={(node) => { cards.current[0] = node; }}><input data-card-primary placeholder="Ask Router…" /></article>
  </main>;
}

/** A screen whose media queries answer as `matching` says. */
function screen(matching: (query: string) => boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: matching(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
}

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; vi.unstubAllGlobals(); (document.activeElement as HTMLElement | null)?.blur(); });
function show() {
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Cards />));
  return host.querySelector("input")!;
}

describe("Home's first ask box on open", () => {
  it("takes the focus with a mouse and keyboard", () => {
    screen(() => false);
    const ask = show();
    expect(document.activeElement).toBe(ask);
  });
  it("stays unfocused on a touch screen, so no keyboard opens over the page", () => {
    screen((query) => query.includes("pointer: coarse"));
    show();
    expect(document.activeElement?.tagName).not.toBe("INPUT");
  });
  it("stays unfocused on a phone-width screen", () => {
    screen((query) => query.includes("max-width: 599px"));
    show();
    expect(document.activeElement?.tagName).not.toBe("INPUT");
  });
});
