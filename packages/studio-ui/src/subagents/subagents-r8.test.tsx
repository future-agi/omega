// @vitest-environment jsdom
// Round 8 of the subagent tree. Under 1200 px the Subagents panel is a modal: Tab stays in it, the page behind it is
// inert, a scrim lies over the page, Esc closes it and focus goes back to where it was. A child still running after its
// turn shows "Running after the turn ended" and a live time while the panel follows it, and the turn's chip reads
// "Done · 1 subagent running". The chip shows its shortcut at rest. The conversation's panel lists the turns
// with a running subagent first. A decision card keeps Approve and Reject in view.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioSubagent } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ trees: {} as Record<string, unknown[]>, narrow: false }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({
    runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: held.trees[runId] ?? [], nodes: []
  }))
}));

vi.mock("../interrupts/DecisionCard.js", () => ({
  DecisionCard: () => <div data-testid="decision-card"><div className="decision-actions"><button type="button">Approve</button><button type="button">Reject</button></div></div>
}));

const view = await import("./SubagentsView.js");
const chatAsk = await import("../chat/ChatAsk.js");
const chip = await import("./subagent-chip.js");
const rows = await import("./subagent-rows.js");

const START = "2026-11-24T10:00:01.000Z";
function node(id: string, status: StudioSubagent["status"], extra: Partial<StudioSubagent> = {}): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: `Task of ${id}`, profileName: "Reviewer", runtime: "shell", status,
    startedAt: status === "refused" ? null : START, endedAt: null, durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    outputPreview: null, outputRecorded: false, startedByTool: true, children: [], ...extra };
}

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  held.narrow = false;
  Object.defineProperty(window, "matchMedia", {
    configurable: true, writable: true,
    value: (query: string) => ({ matches: held.narrow && query.includes("max-width"), media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })
  });
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.trees = {};
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
  return host;
}
async function rerender(element: ReactElement): Promise<void> {
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
}
function key(target: Element, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}
async function later(ms: number): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(ms); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
}

const turns = [{ runId: "run_1", label: "Turn 1", status: "succeeded" }];

/** Chat as the panel lies over it: the message box and Send, then the panel when it is open. */
function Page({ open, close }: { readonly open: boolean; readonly close: () => void }): ReactElement {
  return (
    <>
      <main data-testid="chat"><textarea data-testid="composer" /><button type="button" data-testid="send">Send</button></main>
      {open && <view.ConversationSubagentsDrawer close={close} entryId="lead" threadId="thread_1" turns={turns} />}
    </>
  );
}

describe("under 1200 px the Subagents panel is a modal", () => {
  it("marks itself modal, makes the page behind it inert and lays a scrim over it", async () => {
    held.narrow = true;
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const page = await render(<Page open close={() => undefined} />);
    const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(page.querySelector('[data-testid="chat"]')!.hasAttribute("inert")).toBe(true);
    expect(page.querySelector('[data-testid="subagents-scrim"]')).not.toBeNull();
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("keeps Tab and Shift+Tab inside the panel", async () => {
    // jsdom lays nothing out: every element counts as shown, as a browser would show these.
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    held.narrow = true;
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const page = await render(<Page open close={() => undefined} />);
    const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
    const close = panel.querySelector<HTMLButtonElement>('[data-testid="drawer-close"]')!;
    const row = panel.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
    row.focus();
    expect(key(row, { key: "Tab" }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    key(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(row);
    key(row, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(close);
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("Esc closes it, the page behind it takes input again, and focus goes back to where it was", async () => {
    held.narrow = true;
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const close = vi.fn();
    const page = await render(<Page open={false} close={close} />);
    const composer = page.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')!;
    composer.focus();
    await rerender(<Page open close={close} />);
    const row = page.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
    expect(document.activeElement).toBe(row);
    key(row, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);
    await rerender(<Page open={false} close={close} />);
    expect(page.querySelector('[data-testid="chat"]')!.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(composer);
  });

  it("Tab skips the folding chevrons: the tree is one stop", async () => {
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    held.narrow = true;
    const kid = (id: string) => node(id, "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 });
    held.trees = { run_1: [node("p_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000, children: [kid("c_1")] }),
      node("p_2", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000, children: [kid("c_2")] })] };
    const page = await render(<Page open close={() => undefined} />);
    const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
    const row = panel.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
    row.focus();
    key(row, { key: "Tab" });
    expect(document.activeElement).toBe(panel.querySelector('[data-testid="drawer-close"]'));
    key(document.activeElement!, { key: "Tab" });
    expect(document.activeElement).toBe(row);
  });

  it("Esc closes it when focus has left the panel (a click on its text)", async () => {
    held.narrow = true;
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const close = vi.fn();
    await render(<Page open close={close} />);
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    key(document.body, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("when one panel replaces another, focus goes back to what opened the first", async () => {
    held.narrow = true;
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const close = () => undefined;
    const Swap = ({ which }: { readonly which: "none" | "run" | "conversation" }) => (
      <>
        <main data-testid="chat"><textarea data-testid="composer" /></main>
        {which === "run" && <view.SubagentsDrawer close={close} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />}
        {which === "conversation" && <view.ConversationSubagentsDrawer close={close} entryId="lead" threadId="thread_1" turns={turns} />}
      </>
    );
    const page = await render(<Swap which="none" />);
    const composer = page.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')!;
    composer.focus();
    await rerender(<Swap which="run" />);
    expect(page.querySelector('[data-testid="subagents-drawer"]')!.contains(document.activeElement)).toBe(true);
    await rerender(<Swap which="conversation" />);
    await rerender(<Swap which="none" />);
    expect(document.activeElement).toBe(composer);
  });

  it("a click on the scrim closes it", async () => {
    held.narrow = true;
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const close = vi.fn();
    const page = await render(<Page open close={close} />);
    act(() => { page.querySelector<HTMLElement>('[data-testid="subagents-scrim"]')!.click(); });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("a run's own Subagents panel is a modal too", async () => {
    held.narrow = true;
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const page = await render(<>
      <main data-testid="chat"><textarea /></main>
      <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />
    </>);
    expect(page.querySelector('[data-testid="subagents-drawer"]')!.getAttribute("aria-modal")).toBe("true");
    expect(page.querySelector('[data-testid="chat"]')!.hasAttribute("inert")).toBe(true);
  });

  it("from 1200 px it stays beside the chat: not modal, the page is not inert and Tab from the panel stays in the panel", async () => {
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const page = await render(<Page open close={() => undefined} />);
    const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
    expect(panel.hasAttribute("aria-modal")).toBe(false);
    expect(page.querySelector('[data-testid="chat"]')!.hasAttribute("inert")).toBe(false);
    expect(page.querySelector('[data-testid="subagents-scrim"]')).toBeNull();
    const row = panel.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
    row.focus();
    expect(key(row, { key: "Tab" }).defaultPrevented).toBe(true);
    expect(panel.contains(document.activeElement)).toBe(true);
  });
});

describe("a child still running after its turn", () => {
  it("words: the live time since it started", () => {
    const child = node("s_1", "interrupted");
    expect(rows.subagentLiveTookWords(child, Date.parse("2026-11-24T10:00:31.000Z"))).toBe("30 s so far");
    expect(rows.subagentLiveTookWords(child, Date.parse("2026-11-24T10:00:04.500Z"))).toBe("3.5 s so far");
    expect(rows.subagentLiveTookWords(node("s_2", "interrupted", { startedAt: null }), Date.parse("2026-11-24T10:00:31.000Z"))).toBe("time unknown");
    expect(rows.SUBAGENT_RUNNING_AFTER_TURN).toBe("Running after the turn ended");
  });

  it("the panel's row says it is running and how long so far, live, and its recorded end once there is one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-11-24T10:00:31.000Z"));
    held.trees = { run_1: [node("s_1", "interrupted")] };
    const page = await render(<view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />);
    const row = () => page.querySelector('[data-testid="subagent-row"]')!;
    expect(row().querySelector(".subagent-status")!.textContent).toBe("Running after the turn ended");
    expect(row().querySelector(".subagent-took")!.textContent).toBe("30 s so far");
    await later(2_000);
    expect(row().querySelector(".subagent-took")!.textContent).toBe("32 s so far");
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:41.000Z", durationMs: 40_000, exitCode: 0 })] };
    await later(5_000);
    expect(row().querySelector(".subagent-status")!.textContent).toBe("Finished after the turn");
    expect(row().querySelector(".subagent-took")!.textContent).toBe("40 s");
  });

  it("the conversation's panel shows the live time too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-11-24T10:00:11.000Z"));
    held.trees = { run_1: [node("s_1", "interrupted")] };
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={turns} />);
    const row = page.querySelector('[data-testid="subagent-row"]')!;
    expect(row.querySelector(".subagent-status")!.textContent).toBe("Running after the turn ended");
    expect(row.querySelector(".subagent-took")!.textContent).toBe("10 s so far");
  });

  it("the chip of a turn that is done says so and how many subagents still run", () => {
    expect(chip.subagentChipWords({ total: 1, refused: 0, running: 1, done: true })).toBe("Done · 1 subagent running");
    expect(chip.subagentChipWords({ total: 2, refused: 0, running: 2, done: true })).toBe("Done · 2 subagents running");
    expect(chip.subagentChipWords({ total: 3, refused: 1, running: 1, done: true })).toBe("Done · 3 subagents · 1 running · 1 refused");
    expect(chip.subagentChipWords({ total: 1, refused: 0, running: 0, done: true })).toBe("1 subagent");
    expect(chip.subagentChipWords({ total: 1, refused: 0, running: 1 })).toBe("1 subagent · 1 still running");
  });

  it("on a turn that succeeded the chip reads \"Done · 1 subagent running\"; while the turn runs, or after it failed, as before", async () => {
    // The clock sits a minute after the child's start: the follow is timed from that start.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(START) + 60_000);
    held.trees = { run_1: [node("s_1", "interrupted")] };
    const page = await render(<chip.SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
    expect(page.querySelector('[data-testid="subagent-chip"]')!.textContent).toBe("Done · 1 subagent running");
    await rerender(<chip.SubagentChip runId="run_1" status="failed" onOpen={() => undefined} />);
    expect(page.querySelector('[data-testid="subagent-chip"]')!.textContent).toBe("1 subagent · 1 still running");
  });
});

describe("the chip's shortcut", () => {
  it("is written beside the chip at rest and after focus, hidden from assistive technology (the chip names it)", async () => {
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const page = await render(<chip.SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
    const button = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    expect(page.querySelector('[data-testid="subagent-chip-key"]')).not.toBeNull();
    act(() => { button.focus(); });
    const hint = page.querySelector('[data-testid="subagent-chip-key"]')!;
    expect(hint.textContent).toBe("Alt+S");
    expect(hint.getAttribute("aria-hidden")).toBe("true");
    expect(hint.previousElementSibling).toBe(button);
    act(() => { button.blur(); });
    expect(page.querySelector('[data-testid="subagent-chip-key"]')).not.toBeNull();
  });

  it("is written when the chip is focused by a click too", async () => {
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) { return selector === ":focus-visible" ? false : true; });
    held.trees = { run_1: [node("s_1", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })] };
    const page = await render(<chip.SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
    act(() => { page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!.focus(); });
    expect(page.querySelector('[data-testid="subagent-chip-key"]')).not.toBeNull();
  });
});

describe("the conversation's panel order", () => {
  it("lists the turns with a running subagent first, then the rest latest first, and focuses the first", async () => {
    // The clock sits a minute after the child's start: the follow is timed from that start.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(START) + 60_000);
    held.trees = {
      run_1: [node("s_old", "interrupted")],
      run_2: [],
      run_3: [node("s_new", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })],
      run_4: [node("s_mid", "finished", { endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000 })]
    };
    const all = [
      { runId: "run_4", label: "Turn 4", status: "succeeded" }, { runId: "run_3", label: "Turn 3", status: "succeeded" },
      { runId: "run_2", label: "Turn 2", status: "succeeded" }, { runId: "run_1", label: "Turn 1", status: "succeeded" }
    ];
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={all} />);
    expect([...page.querySelectorAll('[data-testid="subagents-turn"]')].map((group) => group.getAttribute("data-run-id"))).toEqual(["run_1", "run_4", "run_3"]);
    expect((document.activeElement as HTMLElement).getAttribute("data-id")).toBe("s_old");
  });
});

describe("a spawn's ask in Chat", () => {
  it("keeps the Reason box and Approve and Reject in one sticky foot while it waits (chat.css), set by no inline style", async () => {
    const ask = {
      id: "a1", runId: "run_2", threadId: "thread_1", entryId: "lead", workflowId: "lead", kind: "tool", nodeId: "agent", label: "subagent_session_start",
      key: "a1", checkpointId: "cp", reason: "destructive", input: {}, answerSchema: null, breakpoint: null,
      tool: { toolName: "subagent_session_start", callId: "call_a1", inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"],
      status: "pending", createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z", expiresAt: null, resolution: null
    } as unknown as StudioInterrupt;
    const page = await render(<chatAsk.ChatAsk ask={ask} agent="lead" />);
    expect(page.querySelector<HTMLElement>(".decision-actions")!.style.position).toBe("");
    const css = readFileSync(resolve(process.cwd(), "src/chat/chat.css"), "utf8");
    expect(css).toMatch(/\.chat-decision \.decision-foot \{[^}]*position: sticky; bottom: 0;/);
  });
});
