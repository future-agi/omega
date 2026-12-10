// @vitest-environment jsdom
// Subagent tree, task round 10 (component tests with a mocked connection, trace and waiting list, not browser evidence).
// 5a. A turn's Subagents panel (opened from a reply's chip) follows a newer turn of the conversation that starts a spawn
//     after it opened: a running subagent of the new turn, or its pending spawn ask. Focus in the message box stays there.
// 5b. Under 1200 px the panel is a modal: a printable key typed while it is open closes it, and the character goes to the
//     message box, focused.
// 6a. From 1200 px (beside the chat) Tab and Shift+Tab with focus in the panel go around its own controls.
// 6b. Alt+S with nothing to open says so: a short polite status, "No subagents in this conversation", for 3 s.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInterrupt, StudioSubagent } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

const held = vi.hoisted(() => ({
  trees: {} as Record<string, unknown[]>, view: undefined as unknown, narrow: false, decisions: [] as unknown[]
}));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()), useConnection: () => ({ connection, epoch: 0 })
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  listInterrupts: vi.fn(async () => ({ interrupts: [], pending: 0, lastEventId: null })),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({
    runId, status: "succeeded", live: false, endedAt: null, subagents: held.trees[runId] ?? [], nodes: []
  }))
}));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: held.decisions, known: {} }) };
});
vi.mock("../chat/useChat.js", async (original) => ({
  ...(await original<typeof import("../chat/useChat.js")>()),
  useChat: () => ({ view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => true, edit: async () => false, retry: async () => false, stop: () => undefined })
}));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../presets/ModelPicker.js", async (original) => ({ ...(await original<typeof import("../presets/ModelPicker.js")>()), ModelPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));
vi.mock("../interrupts/DecisionCard.js", () => ({ DecisionCard: () => <div data-testid="decision-card" /> }));

const view = await import("./SubagentsView.js");
const { ChatView } = await import("../chat/ChatView.js");

const START = "2026-11-24T10:00:01.000Z";
function session(id: string, status: StudioSubagent["status"]): StudioSubagent {
  const ended = status !== "running";
  return { id, sessionId: id, parentSessionId: null, task: `Task of ${id}`, profileName: "Reviewer", runtime: "shell", status,
    startedAt: START, endedAt: ended ? "2026-11-24T10:00:05.000Z" : null, durationMs: ended ? 4_000 : null, exitCode: ended ? 0 : null,
    code: null, message: null, childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: true, children: [] };
}
function spawnAsk(runId: string): StudioInterrupt {
  return { id: `i_${runId}`, kind: "tool", status: "pending", runId, threadId: "thread_1", entryId: "lead", label: "subagent_spawn",
    tool: { toolName: "subagent_spawn", callId: `c_${runId}`, arguments: { task: "Review" } } } as unknown as StudioInterrupt;
}
type Turn = { readonly runId: string; readonly status: string };
function conversation(turns: readonly Turn[]): StudioChatView {
  return {
    protocol: "studio-chat/1", threadId: "thread_1", entryId: "lead", leaf: turns.at(-1)!.runId, transcriptHash: "sha256:0",
    transcript: turns.flatMap((turn, at) => [{ role: "user", turn: `t${at}`, text: `Ask ${at}` },
      { role: "agent", turn: `t${at}`, runId: turn.runId, status: turn.status, text: `Reply ${at}`, error: null, toolCalls: [] }]),
    navigation: turns.flatMap(() => [{ choices: [], index: 0 }, { choices: [], index: 0 }]), activeRunId: null
  } as unknown as StudioChatView;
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
  held.trees = {}; held.view = undefined; held.decisions = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function settle(): Promise<void> {
  for (let tick = 0; tick < 8; tick += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
}
async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await settle();
  return host;
}
async function rerender(element: ReactElement): Promise<void> {
  await act(async () => { root!.render(element); });
  await settle();
}
function key(target: Element, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}
const at = (runId: string | undefined): GraphRoute => ({ kind: "thread", threadId: "thread_1", runId, xray: 0 }) as GraphRoute;
const chat = (route: GraphRoute): ReactElement => (
  <ChatView route={route} entryId="lead" navigate={() => undefined} theme="light" onThreadChange={() => undefined} title="Lead" runnable onGraph={() => undefined} />
);
const panel = () => document.querySelector<HTMLElement>('[data-testid="subagents-drawer"]');
const panelRows = () => [...(panel()?.querySelectorAll('[data-testid="subagent-row"]') ?? [])].map((row) => row.getAttribute("data-id"));
const box = () => document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
async function openChipOf(runId: string): Promise<void> {
  const reply = [...document.querySelectorAll('[data-testid="subagent-chip"]')];
  const chip = reply.at(runId === "run_1" ? 0 : -1) as HTMLButtonElement | undefined;
  expect(chip, `a chip on ${runId}'s reply`).toBeDefined();
  await act(async () => { chip!.click(); });
  await settle();
}

describe("5a: a turn's panel follows a newer turn's spawn", () => {
  it("re-points the open panel of run_1 to run_2 once the new turn starts a subagent, and keeps focus in the message box", async () => {
    held.view = conversation([{ runId: "run_1", status: "succeeded" }]);
    held.trees = { run_1: [session("s_a", "finished")] };
    await render(chat(at("run_1")));
    await openChipOf("run_1");
    expect(panelRows()).toEqual(["s_a"]);
    // The person types the next message: a new turn starts, with the panel still open on run_1.
    box().focus();
    held.view = conversation([{ runId: "run_1", status: "succeeded" }, { runId: "run_2", status: "running" }]);
    await rerender(chat(at("run_2")));
    expect(panelRows(), "no spawn yet: the panel stays on run_1").toEqual(["s_a"]);
    held.trees = { ...held.trees, run_2: [session("s_b", "running")] };
    held.view = conversation([{ runId: "run_1", status: "succeeded" }, { runId: "run_2", status: "waiting" }]);
    await rerender(chat(at("run_2")));
    await settle();
    expect(panelRows(), "the panel shows the new turn's subagent").toEqual(["s_b"]);
    expect(document.activeElement, "focus stays in the message box").toBe(box());
  });

  it("re-points the open panel of run_1 to run_2 when a spawn ask of the new turn waits", async () => {
    held.view = conversation([{ runId: "run_1", status: "succeeded" }]);
    held.trees = { run_1: [session("s_a", "finished")] };
    await render(chat(at("run_1")));
    await openChipOf("run_1");
    expect(panelRows()).toEqual(["s_a"]);
    held.view = conversation([{ runId: "run_1", status: "succeeded" }, { runId: "run_2", status: "waiting" }]);
    held.decisions = [spawnAsk("run_2")];
    await rerender(chat(at("run_2")));
    expect(panel()!.querySelector('[data-testid="subagents-pending"]'), "the new turn's waiting spawn in the panel").not.toBeNull();
    expect(panelRows()).toEqual([]);
  });

  it("leaves a panel a person opened on an older turn where it is when the newer turn's subagents were already there", async () => {
    held.view = conversation([{ runId: "run_1", status: "succeeded" }, { runId: "run_2", status: "running" }]);
    held.trees = { run_1: [session("s_a", "finished")], run_2: [session("s_b", "running")] };
    await render(chat(at("run_2")));
    await openChipOf("run_1");
    await settle();
    expect(panelRows()).toEqual(["s_a"]);
  });
});

describe("5b: under 1200 px a printable key typed with the modal open goes to the message box", () => {
  it("closes the modal, focuses the message box and types the character there", async () => {
    held.narrow = true;
    held.view = conversation([{ runId: "run_1", status: "succeeded" }]);
    held.trees = { run_1: [session("s_a", "finished")] };
    await render(chat(at("run_1")));
    await openChipOf("run_1");
    expect(panel()!.getAttribute("aria-modal")).toBe("true");
    const row = panel()!.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
    expect(document.activeElement).toBe(row);
    const event = key(row, { key: "h" });
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(panel(), "the modal closed").toBeNull();
    expect(document.activeElement, "focus in the message box").toBe(box());
    expect(box().value).toBe("h");
    // The box takes the next keys as typing does.
    expect(box().closest("[inert]")).toBeNull();
  });

  it("also takes a key typed with focus on the page behind the modal (a click on the panel's text)", async () => {
    held.narrow = true;
    held.view = conversation([{ runId: "run_1", status: "succeeded" }]);
    held.trees = { run_1: [session("s_a", "finished")] };
    await render(chat(at("run_1")));
    await openChipOf("run_1");
    (document.activeElement as HTMLElement).blur();
    key(document.body, { key: "W", shiftKey: true });
    await settle();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(box());
    expect(box().value).toBe("W");
  });

  it("leaves Space, Enter and arrows to the panel's controls", async () => {
    held.narrow = true;
    held.view = conversation([{ runId: "run_1", status: "succeeded" }]);
    held.trees = { run_1: [session("s_a", "finished"), session("s_c", "finished")] };
    await render(chat(at("run_1")));
    await openChipOf("run_1");
    const row = panel()!.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
    key(row, { key: " " });
    key(row, { key: "ArrowDown" });
    await settle();
    expect(panel()).not.toBeNull();
    expect(box().value).toBe("");
  });
});

describe("6a: from 1200 px Tab goes around the panel's own controls", () => {
  function Page(): ReactElement {
    return (
      <>
        <main data-testid="chat"><textarea data-testid="composer" /><button type="button">Send</button></main>
        <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />
      </>
    );
  }

  it("Tab from the last control goes to the first, Shift+Tab from the first to the last", async () => {
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    held.trees = { run_1: [session("s_a", "finished")] };
    const page = await render(<Page />);
    const drawer = page.querySelector('[data-testid="subagents-drawer"]')!;
    expect(drawer.hasAttribute("aria-modal")).toBe(false);
    const close = drawer.querySelector<HTMLButtonElement>('[data-testid="drawer-close"]')!;
    const row = drawer.querySelector<HTMLElement>('[data-testid="subagent-row"]')!;
    row.focus();
    expect(key(row, { key: "Tab" }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    expect(key(close, { key: "Tab", shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(row);
    // The page beside it stays the browser's: not inert, and Tab from the message box is not taken.
    const composer = page.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')!;
    expect(composer.closest("[inert]")).toBeNull();
    composer.focus();
    expect(key(composer, { key: "Tab" }).defaultPrevented).toBe(false);
  });
});

describe("6b: Alt+S with nothing to open says so", () => {
  it("shows a polite status, No subagents in this conversation, for 3 s, and types nothing", async () => {
    held.view = undefined;
    await render(chat(at(undefined)));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const event = key(box(), { key: "ß", code: "KeyS", altKey: true });
    expect(event.defaultPrevented).toBe(true);
    const status = document.querySelector('[data-testid="subagents-none-status"]');
    expect(status, "a status near the chat bar").not.toBeNull();
    expect(status!.getAttribute("role")).toBe("status");
    expect(status!.textContent).toBe("No subagents in this conversation");
    await act(async () => { vi.advanceTimersByTime(3_100); });
    expect(document.querySelector('[data-testid="subagents-none-status"]')).toBeNull();
  });
});

describe("TR10-ADV C: Esc after approving from the reply's waiting chip", () => {
  it("TR10-ADV-ESC-OPENER-GONE gives focus to the reply's chip (or the message box) when the chip that opened the panel left the page", async () => {
    held.view = conversation([{ runId: "run_1", status: "waiting" }]);
    held.trees = { run_1: [] };
    held.decisions = [spawnAsk("run_1")];
    await render(chat(at("run_1")));
    const opener = document.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    expect(opener.textContent).toMatch(/waiting for you/);
    opener.focus();
    await act(async () => { opener.click(); });
    await settle();
    expect(panel(), "the run's panel is open").not.toBeNull();
    // Approved: the ask leaves the waiting list and the reply's chip leaves with it (to show again once the child is read).
    held.decisions = [];
    await rerender(chat(at("run_1")));
    expect(opener.isConnected, "the chip that opened the panel left the page").toBe(false);
    held.trees = { run_1: [session("s_a", "running")] };
    const target = panel()!.querySelector<HTMLElement>("button, [tabindex]") ?? panel()!;
    target.focus();
    key(target, { key: "Escape" });
    await settle();
    expect(panel(), "Esc closed the panel").toBeNull();
    const active = document.activeElement as HTMLElement;
    expect(active, "focus is not dropped to the page's body").not.toBe(document.body);
    expect(active.matches('[data-testid="subagent-chip"], [data-testid="chat-input"]')).toBe(true);
  });
});

describe("TR10-ADV D: Alt+S with the conversation's panel open and a spawn waiting", () => {
  it("TR10-ADV-ALT-S-AGAIN moves focus from the message box to the waiting card", async () => {
    held.view = conversation([{ runId: "run_1", status: "succeeded" }]);
    held.trees = { run_1: [session("s_a", "finished")] };
    await render(chat(at("run_1")));
    key(box(), { key: "ß", code: "KeyS", altKey: true });
    await settle();
    expect(panel()?.getAttribute("data-scope"), "the conversation's panel is open").toBe("conversation");
    held.decisions = [spawnAsk("run_1")];
    await rerender(chat(at("run_1")));
    // The card's stand-in, focusable as the real card is.
    const card = panel()!.querySelector<HTMLElement>('[data-testid="decision-card"]');
    expect(card, "the waiting card in the panel").not.toBeNull();
    card!.setAttribute("data-testid", "decision");
    card!.tabIndex = -1;
    box().focus();
    key(box(), { key: "ß", code: "KeyS", altKey: true });
    await settle();
    expect(document.activeElement, "focus on the panel's waiting card").toBe(card);
  });
});
