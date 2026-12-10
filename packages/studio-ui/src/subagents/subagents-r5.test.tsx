// @vitest-environment jsdom
// Subagents, round 5. A child with a start and no end says "still running", live, on the turn's chip and in its panel
// row, while the turn runs and after it ends, until the trace records its end; the chip's tooltip names Alt+S and a
// refusal's reason. In Chat, Esc in the message box closes the Subagents panel and leaves focus in the message box;
// the open panel keeps the message box and Send clear (the chat column gives up the panel's width); below
// 600 px the chat bar is two rows (the assistant chip, then the model), with the effort in the Run settings sheet and where the
// reply was recorded said once, under the transcript, not behind ⋯.
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioSubagent } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ subagents: [] as unknown[], nodes: [] as unknown[], reads: 0, narrow: false, view: undefined as unknown }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({
    getRun: async () => ({ steps: [], traceId: "trace_1" }), send: async () => ({ calls: [] }),
    // The reply's run was recorded in a project: Chat says where (on a phone, under the transcript).
    listRuns: async () => ({ runs: [{ id: "run_1", project: "p_1", entryId: "lead" }] }), getProject: async () => ({ id: "p_1", name: "Acme" })
  })
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info: connection.info } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info: connection.info } })
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    held.reads += 1;
    return { runId, subagents: structuredClone(held.subagents), nodes: held.nodes, endedAt: null };
  })
}));
vi.mock("../chat/useChat.js", async (original) => ({
  ...(await original<typeof import("../chat/useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: (query: string) => held.narrow && query === "(max-width: 599px)"
}));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => <div data-testid="preset-picker-wrap" />
}));
vi.mock("../presets/ModelPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/ModelPicker.js")>()), ModelPicker: () => <div data-testid="model-picker-wrap" />
}));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));

const { SubagentsDrawer } = await import("./SubagentsView.js");
const chipModule = await import("./subagent-chip.js");
const { SubagentChip, subagentChipWords, subagentCounts } = chipModule;
const { TRACE_FOLLOW_MS } = await import("../calls/useRunTrace.js");
const { ChatView } = await import("../chat/ChatView.js");

// The package's sources (a jsdom test's import.meta.url is not a file URL): vitest runs in the package directory.
const SRC = path.join(process.cwd(), "src");

const at = (ms: number) => new Date(Date.parse("2026-11-24T10:00:00.000Z") + ms).toISOString();

function node(fields: Partial<StudioSubagent> & Pick<StudioSubagent, "id" | "status">): StudioSubagent {
  return {
    sessionId: fields.id, parentSessionId: null, task: "Review diff A", profileName: "Code reviewer", runtime: "shell", startedAt: at(0), endedAt: null,
    durationMs: null, exitCode: null, code: null, message: null, childRunId: null, children: [], outputPreview: null, outputRecorded: false,
    startedByTool: true, ...fields
  };
}
const finished = (id: string) => node({ id, status: "finished", endedAt: at(9_000), durationMs: 9_000, exitCode: 0 });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.subagents = []; held.nodes = []; held.reads = 0; held.narrow = false; held.view = undefined;
  vi.useRealTimers();
});

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await settle();
  return host;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await act(async () => { await Promise.resolve(); });
}

/** Lets the page's follow timer fire (fake timers), then the read it starts settle. */
async function later(ms: number): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await settle();
}

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

describe("R5-1: a child with a start and no end is \"still running\"", () => {
  it("words: \"1 subagent · 1 still running\", singular and plural", () => {
    expect(subagentChipWords({ total: 1, refused: 0, running: 1 })).toBe("1 subagent · 1 still running");
    expect(subagentChipWords({ total: 3, refused: 1, running: 2 })).toBe("3 subagents · 2 still running · 1 refused");
    expect(subagentChipWords({ total: 1, refused: 0 })).toBe("1 subagent");
    expect(subagentChipWords({ total: 1, refused: 0, running: 0 })).toBe("1 subagent");
  });

  it("counts a running child, and one with no end when the turn ended, not one that ended", () => {
    const counts = subagentCounts([node({ id: "a", status: "running" }), node({ id: "b", status: "interrupted" }), finished("c")]);
    expect(counts).toMatchObject({ total: 3, refused: 0, running: 2 });
  });

  it("while the turn runs, the chip says so, and drops it once the trace records the child's end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    held.subagents = [node({ id: "s_1", status: "running" })];
    const page = await mount(<SubagentChip runId="run_1" status="running" onOpen={() => undefined} />);
    const chip = () => page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]');
    expect(chip()?.textContent).toBe("1 subagent · 1 still running");
    expect(chip()?.dataset["running"]).toBe("true");
    held.subagents = [finished("s_1")];
    await later(TRACE_FOLLOW_MS * 2);
    expect(chip()?.textContent).toBe("1 subagent");
    expect(chip()?.dataset["running"]).toBe("false");
  });

  it("after the turn ended, a child still running keeps the chip following until its end is recorded", async () => {
    // The clock sits a minute after the child's start: the follow is timed from that start.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(Date.parse(at(0)) + 60_000);
    held.subagents = [node({ id: "s_1", status: "interrupted" })];
    const page = await mount(<SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
    const chip = () => page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]');
    expect(chip()?.textContent).toBe("Done · 1 subagent running");
    const reads = held.reads;
    held.subagents = [finished("s_1")];
    await later(10_000);
    expect(held.reads).toBeGreaterThan(reads);
    expect(chip()?.textContent).toBe("1 subagent");
    const settled = held.reads;
    await later(30_000);
    expect(held.reads).toBe(settled);
  });

  it("the panel row says \"Still running\" while the child runs, and its end once the trace records it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    held.subagents = [node({ id: "s_1", status: "running" })];
    const page = await mount(<SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId={undefined} focus={undefined} />);
    const row = () => page.querySelector('[data-testid="subagent-row"]');
    expect(row()?.textContent).toContain("Still running");
    held.subagents = [finished("s_1")];
    await later(10_000);
    expect(row()?.textContent).not.toContain("Still running");
    expect(row()?.textContent).toContain("Finished");
  });
});

describe("R5-2: the chip's tooltip", () => {
  it("names Alt+S, and a refusal's reason", async () => {
    held.subagents = [finished("s_1"), node({ id: "s_2", status: "refused", startedAt: null, message: "Subagent limit reached: 1 at a time (maxConcurrent)." })];
    const page = await mount(<SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
    const chip = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    expect(chip.textContent).toBe("2 subagents · 1 refused");
    expect(chip.title).toContain("Alt+S");
    expect(chip.title).toContain("Subagent limit reached: 1 at a time (maxConcurrent).");
  });
});

const view = (): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "lead", leaf: "run_1", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Review it" },
    { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Done", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [{ id: "run_1", leaf: "run_1" }], index: 0 }],
  activeRunId: null
} as unknown as StudioChatView);

const chat = () => (
  <ChatView route={{ kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 }} entryId="lead" navigate={() => undefined} theme="light"
    onThreadChange={() => undefined} title="Lead" runnable onGraph={() => undefined} />
);

describe("R5-3: Chat, the open panel and the message box", () => {
  it("Esc in the message box closes the Subagents panel and leaves focus in the message box", async () => {
    held.view = view();
    held.subagents = [finished("s_1")];
    const page = await mount(chat());
    const chip = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    expect(chip).not.toBeNull();
    chip.focus();
    await act(async () => { chip.click(); });
    await settle();
    expect(page.querySelector('[data-testid="subagents-drawer"]')).not.toBeNull();
    const box = page.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"] textarea, textarea')!;
    box.focus();
    press(box, { key: "Escape" });
    await settle();
    expect(page.querySelector('[data-testid="subagents-drawer"]')).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it("the open panel keeps Send clear: the chat column gives up the panel's width (the layout rule, from 1200 px)", async () => {
    held.view = view();
    held.subagents = [finished("s_1")];
    const page = await mount(chat());
    const workspace = page.querySelector<HTMLElement>('[data-testid="chat-view"]')!;
    expect(workspace.dataset["drawer"]).toBe("");
    const chip = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    await act(async () => { chip.click(); });
    await settle();
    expect(workspace.dataset["drawer"]).toBe("subagents");
    const css = readFileSync(path.join(SRC, "chat", "chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const drawerCss = readFileSync(path.join(SRC, "receipts", "receipts.css"), "utf8");
    expect(drawerCss).toMatch(/\.drawer \{[^}]*width: min\(480px, 100vw\)/);
    expect(css).toMatch(/@media \(min-width: 1200px\) \{\s*\.chat-workspace:not\(\[data-drawer=""\]\) > \.chat-main \{ padding-inline-end: 480px; \}/);
  });
});

describe("R5-4: Chat below 600 px", () => {
  it("the chat bar keeps the title, the assistant, the model, Chat | Graph and ⋯; the effort is in the Run settings sheet, not behind ⋯", async () => {
    held.narrow = true;
    held.view = view();
    const page = await mount(chat());
    // The project link's code loads, then the run's project is read: the phone says where the reply was recorded.
    await vi.waitFor(() => expect(page.querySelector('[data-testid="run-project"]')).not.toBeNull());
    expect(page.querySelector('[data-testid="run-project"]')?.textContent).toBe("Recorded in Acme");
    const bar = page.querySelector('[data-testid="chat-bar"]')!;
    expect(bar.querySelector('.run-bar-main [data-testid="preset-picker-wrap"]')).not.toBeNull();
    expect(bar.querySelector('.run-bar-main [data-testid="model-picker-wrap"]')).not.toBeNull();
    const more = bar.querySelector('[data-testid="run-settings-bar"] [data-testid="run-settings-more"]');
    expect(more).not.toBeNull();
    expect(more!.querySelector('[data-testid="preset-picker-wrap"]')).toBeNull();
    expect(more!.querySelector('[data-testid="model-picker-wrap"]')).toBeNull();
    const menu = page.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!;
    await act(async () => { menu.click(); });
    expect(page.querySelector('[data-testid="chat-run-settings"]')).toBeNull();
  });

  it("the chat bar keeps the title, the assistant, the model, Chat | Graph and ⋯; the project is said once, under the transcript, not behind ⋯", async () => {
    held.narrow = true;
    held.view = view();
    const page = await mount(chat());
    // The project link's code loads, then the run's project is read.
    await vi.waitFor(() => expect(page.querySelector('.chat-note.chat-recorded [data-testid="run-project"]')).not.toBeNull());
    const recorded = page.querySelectorAll('[data-testid="run-project"]');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.textContent).toBe("Recorded in Acme");
    expect(recorded[0]!.closest('[data-testid="chat-bar"]')).toBeNull();
    const bar = page.querySelector('[data-testid="chat-bar"]')!;
    expect(bar.querySelector('.run-bar-main [data-testid="preset-picker-wrap"]')).not.toBeNull();
    expect(bar.querySelector('.run-bar-main [data-testid="model-picker-wrap"]')).not.toBeNull();
    expect(page.querySelector('[data-testid="chat-run-settings-row"]')).toBeNull();
    const more = page.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!;
    await act(async () => { more.click(); });
    // The model here takes no reasoning effort, so the row would hold nothing: ⋯ does not offer it.
    expect(page.querySelector('[data-testid="chat-run-settings"]')).toBeNull();
    expect(page.querySelector('[data-testid="chat-run-settings-row"]')).toBeNull();
  });

  it("wider, the preset and model stay in the bar and ⋯ does not offer them", async () => {
    held.view = view();
    const page = await mount(chat());
    const bar = page.querySelector('[data-testid="chat-bar"]')!;
    expect(bar.querySelector('[data-testid="preset-picker-wrap"]')).not.toBeNull();
    const more = page.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!;
    await act(async () => { more.click(); });
    expect(page.querySelector('[data-testid="chat-run-settings"]')).toBeNull();
  });
});

describe("R5-5: review follow-ups", () => {
  it("after the turn ended, a child that records no end is followed for 30 minutes after its own start, then the reads stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { SUBAGENT_FOLLOW_FOR_MS, SUBAGENT_FOLLOW_MS } = await import("./subagent-follow.js");
    held.subagents = [node({ id: "s_1", status: "interrupted" })];
    vi.setSystemTime(new Date(at(0)));
    await mount(<SubagentChip runId="run_1" status="failed" onOpen={() => undefined} />);
    const first = held.reads;
    for (let spent = 0; spent < SUBAGENT_FOLLOW_FOR_MS; spent += SUBAGENT_FOLLOW_MS) await later(SUBAGENT_FOLLOW_MS);
    await later(SUBAGENT_FOLLOW_MS);
    const reads = held.reads;
    expect(reads - first).toBeGreaterThanOrEqual(SUBAGENT_FOLLOW_FOR_MS / SUBAGENT_FOLLOW_MS - 1);
    expect(reads - first).toBeLessThanOrEqual(SUBAGENT_FOLLOW_FOR_MS / SUBAGENT_FOLLOW_MS + 1);
    await later(SUBAGENT_FOLLOW_FOR_MS);
    expect(held.reads).toBe(reads);
  });

  it("the tooltip gives a refusal's message as it is, and spawn calls that were not allowed under \"Not started\"; Option+S on a Mac", () => {
    const { subagentChipTitle, subagentsShortcutLabel } = chipModule;
    expect(subagentChipTitle({ total: 2, refused: 1 }, ["Refused: limit 1."])).toBe("Show this turn's subagents (Alt+S). Refused: limit 1.");
    expect(subagentChipTitle({ total: 0, refused: 0, notStarted: 2 }, [], ["No approval handler.", "No approval handler."]))
      .toBe("Show why this turn's subagents did not start (Alt+S). Not started: No approval handler.");
    expect(subagentChipTitle({ total: 1, refused: 0 }, [], [], subagentsShortcutLabel("MacIntel"))).toBe("Show this turn's subagents (Option+S)");
    expect(subagentsShortcutLabel("Linux x86_64")).toBe("Alt+S");
  });

  it("Esc that ends a text composition, or with a popover dialog open, leaves the panel open", async () => {
    held.view = view();
    held.subagents = [finished("s_1")];
    const page = await mount(chat());
    const chip = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    await act(async () => { chip.click(); });
    await settle();
    const box = page.querySelector<HTMLTextAreaElement>("textarea")!;
    box.focus();
    press(box, { key: "Escape", isComposing: true });
    await settle();
    expect(page.querySelector('[data-testid="subagents-drawer"]')).not.toBeNull();
    const popover = document.createElement("div");
    popover.setAttribute("role", "dialog");
    document.body.append(popover);
    press(box, { key: "Escape" });
    await settle();
    expect(page.querySelector('[data-testid="subagents-drawer"]')).not.toBeNull();
    popover.remove();
    press(box, { key: "Escape" });
    await settle();
    expect(page.querySelector('[data-testid="subagents-drawer"]')).toBeNull();
  });
});
