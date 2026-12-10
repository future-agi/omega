// @vitest-environment jsdom
// Round 9 of the subagent tree. A spawn call that waits for approval is listed in the Subagents modal (the run's panel
// and the conversation's panel) under "Waiting for you", with its own Approve and Reject, decided through the same API as
// the chat card.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ pending: [] as unknown[], resolve: undefined as undefined | ((...args: unknown[]) => unknown) }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../changes/ProjectProvider.js", () => ({
  useWaiting: () => ({ decisions: held.pending, pending: held.pending, known: {}, runs: {}, record: () => undefined, leaving: new Set(), setLeaving: () => undefined })
}));
const resolveInterrupt = vi.hoisted(() => vi.fn(async (_api: unknown, id: string, request: { decision: string }) => ({ interrupt: { id, status: "resolved", request } })));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  resolveInterrupt,
  listInterrupts: vi.fn(async () => ({ interrupts: held.pending, pending: held.pending.length, lastEventId: null })),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({
    runId, status: "waiting", live: true, endedAt: null, subagents: [], nodes: []
  }))
}));

const view = await import("./SubagentsView.js");

const ask = {
  id: "a1", runId: "run_1", threadId: "thread_1", entryId: "lead", workflowId: "lead", kind: "tool", nodeId: "agent", label: "subagent_session_start",
  key: "a1", checkpointId: "cp", reason: "destructive", input: { profile: "reviewer", task: "Review the diff in src/a.ts" }, answerSchema: null, breakpoint: null,
  tool: { toolName: "subagent_session_start", callId: "call_a1", inputSchema: null, tag: "destructive", risk: null, arguments: { profile: "reviewer", task: "Review the diff in src/a.ts" } },
  decisions: ["approve", "reject"], status: "pending", createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z", expiresAt: null, resolution: null
} as unknown as StudioInterrupt;

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  held.pending = [ask];
  Object.defineProperty(window, "matchMedia", {
    configurable: true, writable: true,
    value: (query: string) => ({ matches: query.includes("max-width"), media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })
  });
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  resolveInterrupt.mockClear();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 6; tick += 1) await act(async () => { await Promise.resolve(); });
  return host;
}
const byName = (scope: Element, name: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].filter((button) => button.textContent?.trim() === name);

const panels: Array<[string, () => ReactElement]> = [
  ["the run's panel", () => <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />],
  ["the conversation's panel", () => <view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1"
    turns={[{ runId: "run_1", status: "waiting", startedAt: "2026-11-24T10:00:00.000Z" } as never]} />]
];

describe("a pending spawn in the Subagents modal", () => {
  for (const [name, make] of panels) {
    it(`${name} lists the waiting spawn with its own Approve and Reject`, async () => {
      const page = await render(make());
      const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
      const pending = panel.querySelector('[data-testid="subagents-pending"]');
      expect(pending, "a subagents-pending container inside the modal").not.toBeNull();
      expect(pending!.textContent).toContain("Waiting for you");
      expect(pending!.textContent).toContain("Review the diff in src/a.ts");
      expect(byName(pending!, "Approve")).toHaveLength(1);
      expect(byName(pending!, "Reject")).toHaveLength(1);
    });

    it(`${name} does not say no subagent started while the spawn waits`, async () => {
      const page = await render(make());
      const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
      expect(panel.querySelector('[data-testid="subagents-pending"]')).not.toBeNull();
      expect(panel.querySelector('[data-testid="subagents-empty"]')).toBeNull();
      expect(panel.textContent).not.toMatch(/started no subagents|started a subagent/);
    });

    it(`${name}: Approve decides the spawn through the chat card's API`, async () => {
      const page = await render(make());
      const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
      const approve = byName(panel, "Approve")[0];
      expect(approve, "an Approve button in the modal").toBeDefined();
      await act(async () => { approve!.click(); });
      for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
      expect(resolveInterrupt).toHaveBeenCalledTimes(1);
      expect(resolveInterrupt.mock.calls[0]![1]).toBe("a1");
      expect(resolveInterrupt.mock.calls[0]![2]).toMatchObject({ decision: "approve" });
    });

    it(`${name}: Reject asks for a reason before it decides`, async () => {
      const page = await render(make());
      const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
      const reject = byName(panel, "Reject")[0];
      expect(reject, "a Reject button in the modal").toBeDefined();
      await act(async () => { reject!.click(); });
      expect(panel.querySelector("textarea, input[type=text]"), "a reason field").not.toBeNull();
    });
  }
});
