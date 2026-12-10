// @vitest-environment jsdom
// Round 11, Reject with an empty reason. The Reason box is required to reject, and the sticky Approve/Reject bar can cover
// it on a narrow screen, so pressing Reject with an empty reason scrolls the box into view and focuses it, in Chat's
// decision form and in the Subagents panel's "Waiting for you" card. This is a jsdom component test (scrollIntoView is a
// spy, no layout); the hit-test at 390x844 and 1440x900 is e2e/subagent-approval-hit.spec.ts, not this file.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ pending: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()),
  useWaiting: () => ({ decisions: held.pending, pending: held.pending, known: {}, runs: {}, record: () => undefined, leaving: new Set(), setLeaving: () => undefined })
}));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  resolveInterrupt: vi.fn(),
  listInterrupts: vi.fn(async () => ({ interrupts: held.pending, pending: held.pending.length, lastEventId: null })),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({ runId, status: "waiting", live: true, endedAt: null, subagents: [], nodes: [] }))
}));

const { ToolDecisionForm } = await import("../calls/ToolDecisionForm.js");
const { SubagentPending } = await import("../subagents/subagent-pending.js");

function ask(id: string): StudioInterrupt {
  const args = { profile: "reviewer", task: `Review ${id}` };
  return {
    id, runId: "run_1", threadId: "thread_1", entryId: "lead", workflowId: "lead", kind: "tool", nodeId: "agent", label: "subagent_session_start",
    key: id, checkpointId: "cp", reason: "destructive", input: args, answerSchema: null, breakpoint: null,
    tool: { toolName: "subagent_session_start", callId: `call_${id}`, inputSchema: null, tag: "destructive", risk: null, arguments: args },
    decisions: ["approve", "reject"], status: "pending", createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z", expiresAt: null, resolution: null
  } as unknown as StudioInterrupt;
}

let root: Root | undefined;
let host: HTMLElement | undefined;
let scrolled: Element[] = [];
beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
  Object.defineProperty(window, "matchMedia", {
    configurable: true, writable: true,
    value: (query: string) => ({ matches: false, media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })
  });
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.pending = [];
  document.body.innerHTML = "";
});

async function mount(node: React.ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(node); });
  for (let tick = 0; tick < 6; tick += 1) await act(async () => { await Promise.resolve(); });
}

function reasonBox(): HTMLTextAreaElement | null {
  return document.querySelector<HTMLTextAreaElement>('[data-testid="decision-reason"]');
}
function rejectButton(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Reject");
}
async function pressReject(): Promise<void> {
  expect(rejectButton(), "a Reject button").toBeDefined();
  await act(async () => { rejectButton()!.click(); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
}

describe("Reject with an empty reason", () => {
  it("in the decision form, focuses the Reason box and scrolls it into view", async () => {
    const decide = vi.fn();
    await mount(<ToolDecisionForm interrupt={ask("a1")} busy={false} problems={new Map()} decide={decide} />);
    expect(reasonBox(), "the Reason box").not.toBeNull();
    await pressReject();
    expect(decide, "no decision without a reason").not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="decision-problem"]'), "the problem is shown").not.toBeNull();
    expect(scrolled, "scrollIntoView ran on the Reason box").toContain(reasonBox());
    expect(document.activeElement, "the Reason box has the focus").toBe(reasonBox());
  });

  it("in the Subagents panel's Waiting for you card, focuses the Reason box and scrolls it into view", async () => {
    held.pending = [ask("a1")];
    await mount(<SubagentPending runId="run_1" threadId="thread_1" />);
    expect(document.querySelector('[data-testid="subagents-pending"]'), "the Waiting for you section").not.toBeNull();
    await pressReject();
    expect(scrolled, "scrollIntoView ran on the Reason box").toContain(reasonBox());
    expect(document.activeElement, "the Reason box has the focus").toBe(reasonBox());
  });
});

describe("the decision form's foot", () => {
  it("holds the Reason box, then Approve, then Reject, in one group", async () => {
    await mount(<ToolDecisionForm interrupt={ask("a1")} busy={false} problems={new Map()} decide={vi.fn()} />);
    const foot = document.querySelector(".decision-foot")!;
    expect(foot, "a foot").not.toBeNull();
    const order = [...foot.querySelectorAll("textarea, button")].map((item) => item.getAttribute("data-testid"));
    expect(order).toEqual(["decision-reason", "decision-approve", "decision-reject"]);
  });
});
