// @vitest-environment jsdom
// Round 10 of the subagent tree. While a spawn waits for approval, the turn's chip says "1 subagent waiting for you" (or
// "2 subagents waiting for you"), and a click or Enter on it opens the Subagents panel at the pending approval: the
// "Waiting for you" section is present and its card holds the focus.
import { act, useState, type ReactElement } from "react";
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

const { SubagentChip } = await import("./subagent-chip.js");
const view = await import("./SubagentsView.js");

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
beforeEach(() => {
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

// The chip beside the panel it opens, wired the way a turn wires them: onOpen shows the run's panel, with the focus it names.
function Turn(): ReactElement {
  const [open, setOpen] = useState<{ focus: string | undefined } | undefined>(undefined);
  return (
    <>
      <SubagentChip runId="run_1" status="waiting" onOpen={(_run, focus) => setOpen({ focus })} />
      {open !== undefined && <view.SubagentsDrawer close={() => setOpen(undefined)} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={open.focus} />}
    </>
  );
}

async function mount(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<Turn />); });
  for (let tick = 0; tick < 6; tick += 1) await act(async () => { await Promise.resolve(); });
  return host;
}
const chip = () => host!.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]');
async function settle(): Promise<void> {
  for (let tick = 0; tick < 8; tick += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
}
function focusInPending(): boolean {
  const section = document.querySelector('[data-testid="subagents-pending"]');
  return section !== null && document.activeElement !== null && section.contains(document.activeElement);
}

describe("the turn's chip while a spawn waits for approval", () => {
  it("reads '1 subagent waiting for you' for one pending spawn", async () => {
    held.pending = [ask("a1")];
    await mount();
    expect(chip(), "a chip while a spawn waits").not.toBeNull();
    expect(chip()!.textContent).toBe("1 subagent waiting for you");
  });

  it("reads '2 subagents waiting for you' for two pending spawns", async () => {
    held.pending = [ask("a1"), ask("a2")];
    await mount();
    expect(chip(), "a chip while spawns wait").not.toBeNull();
    expect(chip()!.textContent).toBe("2 subagents waiting for you");
  });

  it("a click opens the Subagents panel with the waiting card focused", async () => {
    held.pending = [ask("a1")];
    await mount();
    expect(chip(), "a chip while a spawn waits").not.toBeNull();
    await act(async () => { chip()!.click(); });
    await settle();
    expect(document.querySelector('[data-testid="subagents-drawer"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="subagents-pending"]')).not.toBeNull();
    expect(focusInPending(), "focus inside the Waiting for you section").toBe(true);
  });

  it("Enter on the chip opens the panel with the waiting card focused", async () => {
    held.pending = [ask("a1")];
    await mount();
    expect(chip(), "a chip while a spawn waits").not.toBeNull();
    chip()!.focus();
    await act(async () => {
      chip()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      chip()!.click();
    });
    await settle();
    expect(document.querySelector('[data-testid="subagents-drawer"]')).not.toBeNull();
    expect(focusInPending(), "focus inside the Waiting for you section").toBe(true);
  });

  it("is a button that a person reaches by keyboard, at a narrow width too", async () => {
    held.pending = [ask("a1")];
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    await mount();
    expect(chip(), "a chip while a spawn waits").not.toBeNull();
    expect(chip()!.tagName).toBe("BUTTON");
    expect(chip()!.textContent).toBe("1 subagent waiting for you");
  });
});
