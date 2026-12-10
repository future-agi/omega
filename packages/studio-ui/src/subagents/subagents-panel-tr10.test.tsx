// @vitest-environment jsdom
// Round 10 of the Subagents panel (task 15817, group g1-panel). Approving a spawn with the panel open shows a "Starting
// subagent…" row at once (the trace read again right away and every moment until the child appears), with focus on that
// row as the card leaves and then on the child's row; a rejection shows no such row. The panel's copy of the approval
// card names its textboxes as Chat's card does, and calls the agent as Chat does ("Lead"). Alt+S with a spawn waiting
// puts focus on the waiting card, not the panel's heading. Component tests with the trace tree and the waiting list
// mocked: not browser evidence.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";

const store = vi.hoisted(() => ({
  pending: [] as unknown[], known: {} as Record<string, unknown>, version: 0, listeners: new Set<() => void>(),
  bump() { this.version += 1; for (const listener of this.listeners) listener(); }
}));
const trace = vi.hoisted(() => ({ subagents: [] as unknown[], nodes: [] as unknown[], reads: 0 }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../changes/ProjectProvider.js", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => { store.listeners.add(listener); return () => { store.listeners.delete(listener); }; };
  const record = (item: { id: string }) => { store.known = { ...store.known, [item.id]: item }; store.bump(); };
  return {
    useWaiting: () => {
      useSyncExternalStore(subscribe, () => store.version);
      return { decisions: store.pending, pending: store.pending, known: store.known, runs: {}, record, leaving: new Set(), setLeaving: () => undefined };
    }
  };
});
const resolveInterrupt = vi.hoisted(() => vi.fn(async (_api: unknown, id: string, request: { decision: string; reason?: string }) => ({
  interrupt: {
    id, runId: "run_1", threadId: "thread_1", entryId: "lead", kind: "tool", status: "resolved", label: "subagent_session_start",
    tool: { toolName: "subagent_session_start", callId: "call_a1", inputSchema: null, tag: "destructive", risk: null, arguments: {} },
    resolution: { decision: request.decision, reason: request.reason ?? null, resolvedAt: "2026-11-24T10:00:05.000Z", receiptId: "rc", by: "you" },
    updatedAt: "2026-11-24T10:00:05.000Z", createdAt: "2026-11-24T10:00:00.000Z"
  }
})));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  resolveInterrupt,
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    trace.reads += 1;
    return { runId, status: "running", live: true, endedAt: null, subagents: trace.subagents, nodes: trace.nodes };
  })
}));

const view = await import("./SubagentsView.js");
const { ChatAsk } = await import("../chat/ChatAsk.js");

const TASK_SCHEMA = {
  type: "object", required: ["profile", "task"],
  properties: { profile: { type: "string", title: "Profile" }, task: { type: "string", title: "Task" } }
};

function makeAsk(inputSchema: unknown = null): StudioInterrupt {
  return {
    id: "a1", runId: "run_1", threadId: "thread_1", entryId: "lead", workflowId: "lead", kind: "tool", nodeId: "agent", label: "subagent_session_start",
    key: "a1", checkpointId: "cp", reason: "destructive", input: { profile: "reviewer", task: "Review the diff in src/a.ts" }, answerSchema: null, breakpoint: null,
    tool: { toolName: "subagent_session_start", callId: "call_a1", inputSchema, tag: "destructive", risk: null, arguments: { profile: "reviewer", task: "Review the diff in src/a.ts" } },
    decisions: ["approve", "reject"], status: "pending", createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z", expiresAt: null, resolution: null
  } as unknown as StudioInterrupt;
}

const child = {
  id: "sess_1", sessionId: "sess_1", parentSessionId: null, task: "Review the diff in src/a.ts", profileName: "reviewer", runtime: "omega",
  status: "running", startedAt: "2026-11-24T10:00:06.000Z", endedAt: null, durationMs: null, exitCode: null, code: null, message: null,
  childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: true, children: []
};

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  store.pending = [makeAsk()]; store.known = {}; store.version = 0;
  trace.subagents = []; trace.nodes = []; trace.reads = 0;
  Object.defineProperty(window, "matchMedia", {
    configurable: true, writable: true,
    value: (query: string) => ({ matches: false, media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })
  });
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  resolveInterrupt.mockClear();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

async function flush(times = 8): Promise<void> {
  for (let tick = 0; tick < times; tick += 1) await act(async () => { await Promise.resolve(); });
}
async function render(element: ReactElement, before?: () => void): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  before?.();
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await flush();
  return host;
}
async function advance(ms: number): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await flush();
}
const byName = (scope: Element, name: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].filter((button) => button.textContent?.trim() === name);
const drawer = (page: HTMLElement) => page.querySelector<HTMLElement>('[data-testid="subagents-drawer"]')!;
const EMPTY_WORDS = /started no subagents|started a subagent/;

const panels: Array<[string, () => ReactElement]> = [
  ["the run's panel", () => <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />],
  ["the conversation's panel", () => <view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1"
    turns={[{ runId: "run_1", status: "waiting", label: "Turn 1: Review it" }]} />]
];

describe("TR10 fix 1: approving a spawn with the panel open", () => {
  for (const [name, make] of panels) {
    it(`TR10-STARTING-ROW ${name} shows "Starting subagent…" in place of the empty words after Approve`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      await act(async () => { byName(drawer(page), "Approve")[0]!.click(); });
      await flush();
      const panel = drawer(page);
      expect(panel.querySelector('[data-testid="subagents-pending"]'), "the card left the waiting list").toBeNull();
      const starting = panel.querySelector<HTMLElement>('[data-testid="subagents-starting"]');
      expect(starting, "a starting row while the child starts").not.toBeNull();
      expect(starting!.textContent).toContain("Starting subagent…");
      expect(panel.querySelector('[data-testid="subagents-empty"]')).toBeNull();
      expect(panel.textContent).not.toMatch(EMPTY_WORDS);
    });

    it(`TR10-STARTING-FOCUS ${name} moves focus to the starting row as the card leaves, then to the child's row`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      const approve = byName(drawer(page), "Approve")[0]!;
      approve.focus();
      await act(async () => { approve.click(); });
      await flush();
      expect(document.activeElement, "focus is not dropped to the page's body").not.toBe(document.body);
      expect((document.activeElement as HTMLElement).dataset.testid).toBe("subagents-starting");
      trace.subagents = [child];
      await advance(1_000);
      const row = drawer(page).querySelector<HTMLElement>('[data-testid="subagent-row"]');
      expect(row, "the child's row once the trace has it").not.toBeNull();
      expect(drawer(page).querySelector('[data-testid="subagents-starting"]')).toBeNull();
      expect(document.activeElement).toBe(row);
    });

    it(`TR10-STARTING-READS ${name} reads the trace at once after the decision and keeps reading until the child appears`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      const before = trace.reads;
      await act(async () => { byName(drawer(page), "Approve")[0]!.click(); });
      await flush();
      expect(trace.reads, "a read right after the decision").toBeGreaterThan(before);
      const first = trace.reads;
      await advance(600);
      expect(trace.reads, "another read within a short interval").toBeGreaterThan(first);
      const second = trace.reads;
      await advance(600);
      expect(trace.reads).toBeGreaterThan(second);
      trace.subagents = [child];
      await advance(600);
      expect(drawer(page).querySelector('[data-testid="subagent-row"]')).not.toBeNull();
      const settled = trace.reads;
      await advance(600);
      expect(trace.reads, "the quick reads stop once the child is there").toBe(settled);
    });

    it(`TR10-STARTING-ELSEWHERE ${name} shows the starting row and reads again when the ask is approved elsewhere`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      const before = trace.reads;
      const decided = (await resolveInterrupt({}, "a1", { decision: "approve" })).interrupt;
      await act(async () => { store.known = { a1: decided }; store.bump(); });
      await flush();
      const panel = drawer(page);
      expect(panel.querySelector('[data-testid="subagents-pending"]')).toBeNull();
      expect(panel.querySelector('[data-testid="subagents-starting"]'), "a starting row for a spawn approved in the chat").not.toBeNull();
      expect(panel.textContent).not.toMatch(EMPTY_WORDS);
      expect(trace.reads).toBeGreaterThan(before);
    });

    it(`TR10-REJECT-NO-STARTING ${name} shows no starting row after a rejection`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      const panel = drawer(page);
      const reason = panel.querySelector<HTMLTextAreaElement>('[data-testid="decision-reason"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
        setter.call(reason, "Not this one");
        reason.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { byName(panel, "Reject")[0]!.click(); });
      await flush();
      expect(resolveInterrupt).toHaveBeenCalledTimes(1);
      expect(resolveInterrupt.mock.calls[0]![2]).toMatchObject({ decision: "reject" });
      await advance(1_000);
      expect(drawer(page).querySelector('[data-testid="subagents-starting"]')).toBeNull();
    });
  }
});

describe("TR10 fix 3a: the panel's approval card matches Chat's", () => {
  for (const schema of [null, TASK_SCHEMA]) {
    it(`TR10-CARD-LABELS the panel's textboxes have the labels Chat's card gives (${schema === null ? "raw JSON" : "form"})`, async () => {
      store.pending = [makeAsk(schema)];
      const page = await render(
        <>
          <ChatAsk ask={makeAsk(schema)} agent="Lead" />
          <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />
        </>
      );
      const chatCard = page.querySelector<HTMLElement>('.chat-decision [data-testid="decision"]')!;
      const panelCard = drawer(page).querySelector<HTMLElement>('[data-testid="decision"]')!;
      expect(chatCard).not.toBeNull();
      expect(panelCard).not.toBeNull();
      const names = (card: HTMLElement) => [...card.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("textarea, input")]
        .map((box) => [...(box.labels ?? [])].map((label) => label.textContent?.trim()).join(" "));
      const chatNames = names(chatCard);
      expect(chatNames.every((label) => label !== "")).toBe(true);
      expect(names(panelCard)).toEqual(chatNames);
    });
  }

  it("TR10-CARD-ASKER the panel's card calls the agent as Chat does (Lead, not lead)", async () => {
    const page = await render(
      <>
        <ChatAsk ask={makeAsk()} agent="Lead" />
        <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />
      </>
    );
    const chatCard = page.querySelector<HTMLElement>('.chat-decision [data-testid="decision"]')!;
    const panelCard = drawer(page).querySelector<HTMLElement>('[data-testid="decision"]')!;
    expect(panelCard.getAttribute("aria-label")).toBe(chatCard.getAttribute("aria-label"));
    expect(panelCard.querySelector("strong")!.textContent).toBe(chatCard.querySelector("strong")!.textContent);
    expect(panelCard.querySelector("strong")!.textContent).toMatch(/^Lead /);
  });
});

describe("TR10 fix 3b: Alt+S with a spawn waiting", () => {
  it("TR10-ALT-S-FOCUS the conversation's panel puts focus on the waiting card, not its heading (from the message box)", async () => {
    let box: HTMLTextAreaElement | undefined;
    await render(panels[1]![1](), () => {
      box = document.createElement("textarea");
      document.body.append(box);
      box.focus();
      box.value = "typed";
    });
    const active = document.activeElement as HTMLElement;
    expect(active.tagName).not.toBe("H2");
    expect(active.dataset.testid).toBe("decision");
    expect(active.closest('[data-testid="subagents-drawer"]')).not.toBeNull();
  });

  it("TR10-ALT-S-FOCUS-BODY the conversation's panel keeps focus on the waiting card once every turn is read", async () => {
    await render(panels[1]![1]());
    await flush();
    const active = document.activeElement as HTMLElement;
    expect(active.dataset.testid).toBe("decision");
    expect(active.closest('[data-testid="subagents-drawer"]')).not.toBeNull();
  });
});

const rejectedCall = {
  kind: "tool", seq: 1, at: "2026-11-24T10:00:05.000Z", call: { callId: "call_a1", toolName: "subagent_session_start", source: "agent", tag: "destructive",
    status: "not-run", startedAt: null, durationMs: null, progress: [], error: JSON.stringify({ approval: "rejected", reason: "Not this one" }), arguments: null }
};
const rejectedWait = { kind: "wait", id: "wait:a1", parentId: null, nodeId: "agent", occurrence: 1, waitKind: "tool", label: "subagent_session_start", decision: "reject", withdrawn: false };
// A turn that is over: its group is not read again on the turn's own account.
const endedPanels: Array<[string, () => ReactElement]> = [
  panels[0]!,
  ["the conversation's panel", () => <view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1"
    turns={[{ runId: "run_1", status: "succeeded", label: "Turn 1: Review it" }]} />]
];
async function rejectInPanel(page: HTMLElement, focusButton = true): Promise<void> {
  const panel = drawer(page);
  const reason = panel.querySelector<HTMLTextAreaElement>('[data-testid="decision-reason"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(reason, "Not this one");
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const reject = byName(panel, "Reject")[0]!;
  if (focusButton) reject.focus();
  await act(async () => { reject.click(); });
  // The trace records the rejection as the decision lands.
  trace.nodes = [rejectedCall, rejectedWait];
  await flush();
}

describe("TR10-ADV A: a rejection with the panel open reads the trace again", () => {
  for (const [name, make] of endedPanels) {
    it(`TR10-ADV-REJECT-REREAD ${name} says "You rejected 1 spawn call" within a moment, not the setup words`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      await rejectInPanel(page);
      await advance(1_000);
      const panel = drawer(page);
      expect(panel.textContent, "the panel reads the rejection").toContain("You rejected 1 spawn call");
      expect(panel.textContent).not.toMatch(EMPTY_WORDS);
      expect(panel.textContent).not.toContain("How subagents reach Studio");
    });

    it(`TR10-ADV-REJECT-READS-STOP ${name} stops the quick reads once the trace has the rejection`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      const before = trace.reads;
      await rejectInPanel(page);
      await advance(1_000);
      expect(trace.reads, "a read after the rejection").toBeGreaterThan(before);
      const settled = trace.reads;
      await advance(3_000);
      expect(trace.reads, "no more quick reads").toBe(settled);
    });
  }
});

describe("TR10-ADV B: focus after a rejection in the panel", () => {
  for (const [name, make] of endedPanels) {
    it(`TR10-ADV-REJECT-FOCUS ${name} moves focus to the panel's rejected words, not the page's body`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const page = await render(make());
      await rejectInPanel(page);
      await advance(1_000);
      const active = document.activeElement as HTMLElement;
      expect(active, "focus is not dropped to the page's body").not.toBe(document.body);
      expect(active.closest('[data-testid="subagents-empty"]'), "focus on the panel's empty words").not.toBeNull();
      expect(active.textContent).toContain("You rejected 1 spawn call");
    });

    it(`TR10-ADV-REJECT-FOCUS-KEEP ${name} leaves focus where it is when it is not on the page's body`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      let box: HTMLTextAreaElement | undefined;
      const page = await render(make(), () => { box = document.createElement("textarea"); document.body.append(box); });
      box!.focus();
      await rejectInPanel(page, false);
      await advance(1_000);
      expect(document.activeElement).toBe(box);
    });
  }
});
