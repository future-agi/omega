// @vitest-environment jsdom
// Chat opened on a Graph run centres that run's row; a message sent then brings the end of the conversation into view (the
// new message, then its reply as it grows), not the Graph run's row again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { Transcript } from "./Transcript.js";

const user = (turn: string, text: string) => ({ role: "user", turn, text }) as unknown as StudioChatMessage;
const agent = (turn: string, runId: string, status: string) =>
  ({ role: "agent", turn, runId, status, text: status === "running" ? "" : "ok", toolCalls: [], error: null }) as unknown as StudioChatMessage;
const graphRuns = [{ id: "workflow_run_g", createdAt: "2026-11-24T10:05:00Z", summary: "order_id A-1003", result: "Result: status shipped" }];
const times = new Map([["run_1", "2026-11-24T10:00:00Z"], ["run_2", "2026-11-24T10:10:00Z"]]);

let root: Root | undefined, host: HTMLElement | undefined;
const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
// Each scroll the view makes: the element it brought into view and where.
const scrolls: { element: Element; block: string | undefined }[] = [];
beforeEach(() => {
  observers.length = 0;
  scrolls.length = 0;
  vi.stubGlobal("ResizeObserver", class {
    private readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
    constructor(callback: ResizeObserverCallback) { this.entry = { callback, targets: [] }; observers.push(this.entry); }
    observe(target: Element) { this.entry.targets.push(target); }
    unobserve() { /* not used */ }
    disconnect() { this.entry.targets.length = 0; }
  });
  Element.prototype.scrollIntoView = function (this: Element, options?: boolean | ScrollIntoViewOptions) {
    scrolls.push({ element: this, block: typeof options === "object" ? options.block : undefined });
  };
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });

async function show(messages: readonly StudioChatMessage[]): Promise<void> {
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  await act(async () => {
    root!.render(<Transcript messages={messages} navigation={messages.map(() => ({ choices: [], index: 0 }))} title="Support" loading={false}
      showTools={false} actions={false} onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined}
      graphRuns={graphRuns} runTimes={times} focusRun="workflow_run_g" />);
  });
}

const grow = () => act(() => { for (const observer of observers) if (observer.targets.length > 0) observer.callback([], observer as unknown as ResizeObserver); });
const atEnd = (scroll: { element: Element; block: string | undefined } | undefined) =>
  scroll !== undefined && scroll.block === "end" && scroll.element.parentElement?.classList.contains("chat-column") === true && scroll.element.nextElementSibling === null;

describe("a message sent in Chat opened on a Graph run", () => {
  it("centres the Graph run's row when Chat opens on it", async () => {
    await show([user("t1", "Where is my order?"), agent("t1", "run_1", "succeeded")]);
    const row = host!.querySelector("[data-focus]");
    expect(row, "the Graph run's row").not.toBeNull();
    expect(scrolls.at(-1)).toEqual({ element: row, block: "center" });
  });
  it("brings the new message and its reply into view, and keeps them there as the reply grows", async () => {
    await show([user("t1", "Where is my order?"), agent("t1", "run_1", "succeeded")]);
    scrolls.length = 0;
    await show([user("t1", "Where is my order?"), agent("t1", "run_1", "succeeded"), user("t2", "And the other one?"), agent("t2", "run_2", "running")]);
    expect(atEnd(scrolls.at(-1)), "scrolled to the end after the send").toBe(true);
    scrolls.length = 0;
    grow();
    expect(scrolls.length, "followed the growing reply").toBeGreaterThan(0);
    expect(scrolls.every(atEnd), "never back to the Graph run's row").toBe(true);
  });
});
