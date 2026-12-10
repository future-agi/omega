// @vitest-environment jsdom
// The conversation's message box takes the focus by itself only with a mouse and keyboard. On a touch screen of any
// width (a tablet too) it stays put, since focusing it opens the on-screen keyboard over the story; a tap opens it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function screen(matching: (query: string) => boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: matching(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
}

let host: HTMLDivElement | undefined, root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); (document.activeElement as HTMLElement | null)?.blur(); });
async function show() {
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Composer entryId="router" agent="Router" schema={null} lastInput={undefined} phase={{ kind: "idle" }} busy={false}
    problem={undefined} onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} messageAgent />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return host.querySelector<HTMLElement>('[data-testid="composer-message"]')!;
}

describe("the message box on open", () => {
  it("takes the focus with a mouse and keyboard", async () => {
    screen(() => false);
    const box = await show();
    expect(document.activeElement).toBe(box);
  });
  it("stays unfocused on a wide touch screen", async () => {
    screen((query) => query.includes("pointer: coarse"));
    const box = await show();
    // The conversation box reads as Chat's ("Message Router"); Home's cards say "Ask Router…".
    expect(box.getAttribute("placeholder")).toBe("Message Router");
    expect(document.activeElement).not.toBe(box);
  });
});
