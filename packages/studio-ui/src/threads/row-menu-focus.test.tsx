// @vitest-environment jsdom
// A conversation's ⋯ menu gives focus back to its ⋯ when Esc closes it, as Runs › Run actions does, rather than dropping it to
// the page's body, where the next Tab starts over from the top. Deterministic component interactions in jsdom.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { ThreadRow } from "./ThreadRow.js";
import { railThread } from "./shown-thread.js";

const info = { store: { deletesRuns: true }, caller: { may: [] as string[] } };
const connection = { call: () => Promise.reject(new Error("not in this fixture")), get info() { return info; } };
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));

const thread: StudioThread = {
  id: "thread_1", entryId: "support", name: "Support conversation", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
};
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => {
    root!.render(<ul><ThreadRow shown={railThread(thread, new Set<string>())} current={false} currentRunId={undefined} showEntry={false}
      openThread={() => undefined} openRun={() => undefined} rename={() => undefined} askDelete={() => undefined} copy={() => undefined}
      saveMetadata={() => Promise.resolve()} /></ul>);
  });
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

describe("a conversation's ⋯ menu and Esc", () => {
  it("closes and puts focus back on the ⋯ it was opened from", async () => {
    const trigger = host!.querySelector<HTMLElement>('[data-testid="thread-menu"]')!;
    trigger.focus();
    await act(async () => { trigger.click(); });
    const first = host!.querySelector<HTMLElement>('[role="menu"] button')!;
    expect(document.activeElement, "the menu takes focus on its first item").toBe(first);
    await act(async () => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(host!.querySelector('[role="menu"]'), "Esc closed the menu").toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
