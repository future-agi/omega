// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MonitorAction } from "../monitor/MonitorAction.js";
import { useHomeKeys } from "./useHomeKeys.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { info: { capabilities: ["run-analytics"] } } }) }));
vi.mock("../monitor/monitor-chunk.js", () => ({ MonitorSheet: () => <div data-testid="monitor-sheet" /> }));

function Home() {
  const home = useRef<HTMLElement>(null);
  useHomeKeys(home, true);
  return <>
    <header><MonitorAction /></header>
    <main ref={home}>
      <article className="agent-card" tabIndex={-1}><input data-card-primary aria-label="Ask Router" /></article>
      <article className="agent-card" tabIndex={-1}><input data-card-primary aria-label="Ask Review" /></article>
    </main>
  </>;
}

it("reaches the header Monitor in one shortcut from the initially focused ask box", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const press = (options: KeyboardEventInit) => act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...options }));
  });
  try {
    act(() => root.render(<Home />));
    const router = container.querySelector<HTMLInputElement>('[aria-label="Ask Router"]')!;
    expect(document.activeElement).toBe(router);
    press({ key: "M", code: "KeyM", altKey: true, shiftKey: true });
    expect(document.activeElement).toBe(container.querySelector('[data-testid="monitor-open"]'));
    expect(container.querySelector('[data-testid="monitor-sheet"]')).toBeNull();

    // With the focus on nothing, as Home leaves it at a phone's width, the shortcut works the same.
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.activeElement).toBe(document.body);
    press({ key: "M", code: "KeyM", altKey: true, shiftKey: true });
    expect(document.activeElement).toBe(container.querySelector('[data-testid="monitor-open"]'));

    // With a sheet open over Home and the focus on nothing in it, the page behind keeps its hands off.
    act(() => (document.activeElement as HTMLElement).blur());
    const sheet = document.body.appendChild(document.createElement("div"));
    sheet.setAttribute("aria-modal", "true");
    sheet.getClientRects = () => ({ length: 1 }) as unknown as DOMRectList;
    press({ key: "M", code: "KeyM", altKey: true, shiftKey: true });
    expect(document.activeElement).toBe(document.body);
    sheet.remove();

    act(() => router.focus());
    press({ key: "ArrowDown" });
    expect(document.activeElement).toBe(container.querySelectorAll("article")[1]);
    press({ key: "ArrowUp" });
    expect(document.activeElement).toBe(container.querySelectorAll("article")[0]);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
