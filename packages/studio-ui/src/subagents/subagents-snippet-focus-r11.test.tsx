// @vitest-environment jsdom
// Round 11 of the subagent tree (component tests with a mocked connection and trace, not browser evidence).
// 1. The not-allowed code line wraps inside its box (the CSS contract is read from subagents.css, as jsdom does no layout),
//    and Copy still copies the exact unwrapped text.
// 2. A spawn refused for the concurrency limit gets a copyable `maxConcurrent` snippet in the panel, with the same Copy/Copied control.
// 3. Enter on the focused chip in Chat opens the Subagents panel with focus on the first tree row, as Alt+S does, also when the
//    panel is already open and focus returned to the chip.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

const held = vi.hoisted(() => ({ trees: {} as Record<string, { subagents: unknown[]; nodes: unknown[] }>, view: undefined as unknown }));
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
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    const tree = held.trees[runId] ?? { subagents: [], nodes: [] };
    return { runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: tree.subagents, nodes: tree.nodes };
  })
}));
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

const SNIPPET = "export const app = (studio: ReturnType<typeof studioRuntimeHooks>) => createOmega({ ...studio, agents: [lead], providers, trace });";
const NO_HANDLER = JSON.stringify({ approval: "rejected", reason: "Tool approval is required, but no approval handler is configured." });
const CSS = readFileSync(resolve(process.cwd(), "src/subagents/subagents.css"), "utf8");

function session(id: string, status: StudioSubagent["status"], message: string | null = null, code: string | null = null): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: `Task of ${id}`, profileName: "Reviewer", runtime: "shell", status,
    startedAt: "2026-11-24T10:00:01.000Z", endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000, exitCode: null, code, message,
    childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: true, children: [] };
}
function toolCall(callId: string, error: string | null): StudioTraceNode {
  return { kind: "tool", id: `tool:${callId}`, seq: 1, at: "2026-11-24T10:00:00.000Z", call: { callId, toolName: "subagent_session_start", source: "model",
    tag: "destructive", status: "not-run", startedAt: null, durationMs: null, progress: [], error, arguments: null } } as unknown as StudioTraceNode;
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
  held.trees = {}; held.view = undefined;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 6; tick += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  return host;
}
const drawer = (): ReactElement => <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_2" run={undefined} threadId="thread_1" focus={undefined} />;
async function clickCopy(scope: Element, writeText: ReturnType<typeof vi.fn>): Promise<void> {
  const copy = [...scope.querySelectorAll("button")].find((button) => button.textContent === "Copy");
  expect(copy, "a Copy button").toBeDefined();
  await act(async () => { copy!.click(); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
  expect(writeText).toHaveBeenCalledTimes(1);
}
function rule(selector: RegExp): string {
  return [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => selector.test(m[1]!.trim())).map((m) => m[2]).join(";");
}

describe("the not-allowed code line", () => {
  it("wraps inside its box (pre-wrap, breaking long words) while Copy copies the exact unwrapped text", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    held.trees = { run_2: { subagents: [], nodes: [toolCall("c2", NO_HANDLER)] } };
    const page = await render(drawer());
    const empty = page.querySelector('[data-testid="subagents-empty"]')!;
    const code = empty.querySelector('[data-testid="subagents-fix-snippet"]')!;
    expect(code.textContent).toBe(SNIPPET);
    // The code text and its pre both let the line wrap: no rule leaves `white-space: pre` / nowrap on them.
    const css = rule(/subagents-fix-code/);
    expect(css).toMatch(/white-space:\s*(pre-wrap|break-spaces)/);
    expect(css).toMatch(/(overflow-wrap:\s*(anywhere|break-word)|word-break:\s*break-all)/);
    expect(rule(/subagents-fix-code\s+code/)).not.toMatch(/white-space:\s*pre\s*(;|$)/);
    await clickCopy(empty, writeText);
    expect(writeText).toHaveBeenCalledWith(SNIPPET);
    expect(code.textContent).toBe(SNIPPET);
  });
});

describe("a spawn refused for the concurrency limit", () => {
  const refusal = session("s_cap", "refused", "Subagent not started: 1 subagents are already running for this run, the limit is 1. Wait for one to finish, or set maxConcurrent higher.", "subagent_concurrency_limit");
  const depth = session("s_depth", "refused", "Subagent not started: this spawn would be depth 4, past the limit of 3. Set maxDepth higher, or Infinity, to allow deeper chains.", "subagent_depth_limit");

  it("shows a short maxConcurrent snippet in the panel, copied exactly with Copy then Copied", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    held.trees = { run_2: { subagents: [session("s_ok", "finished"), refusal], nodes: [] } };
    const page = await render(drawer());
    const panel = page.querySelector('[data-testid="subagents-drawer"]')!;
    // Where the refusal is explained: on the panel, or in the refused row's detail.
    if (panel.querySelector('code[data-testid="subagents-fix-snippet"]') === null) {
      const row = [...panel.querySelectorAll<HTMLElement>('[role="treeitem"]')].find((item) => item.getAttribute("data-id") === "s_cap");
      await act(async () => { row?.click(); });
    }
    const code = panel.querySelector('code[data-testid="subagents-fix-snippet"]');
    expect(code, "a snippet near the cap refusal").not.toBeNull();
    const text = code!.textContent ?? "";
    expect(text).toContain("maxConcurrent");
    expect(text.length).toBeLessThan(160);
    expect(text).not.toContain("studioRuntimeHooks");
    await clickCopy(panel, writeText);
    expect(writeText).toHaveBeenCalledWith(text);
    expect([...panel.querySelectorAll("button")].some((button) => button.textContent === "Copied")).toBe(true);
  });

  it("gives no maxConcurrent snippet for a refusal that is not the cap", async () => {
    held.trees = { run_2: { subagents: [session("s_ok", "finished"), depth], nodes: [] } };
    const page = await render(drawer());
    expect(page.textContent ?? "").not.toContain("maxConcurrent:");
    expect(page.querySelector('[data-testid="subagents-fix-snippet"]')).toBeNull();
  });
});

describe("Enter on the focused chip in Chat", () => {
  const thread = (): StudioChatView => ({
    protocol: "studio-chat/1", threadId: "thread_1", entryId: "lead", leaf: "run_1", transcriptHash: "sha256:0",
    transcript: [{ role: "user", turn: "t1", text: "go" }, { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "ok", error: null, toolCalls: [] }],
    navigation: [{ choices: [], index: 0 }, { choices: [], index: 0 }], activeRunId: null
  } as unknown as StudioChatView);
  const chatPage = (): ReactElement => (
    <ChatView route={{ kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as GraphRoute} entryId="lead" navigate={() => undefined} theme="light"
      onThreadChange={() => undefined} title="Lead" runnable onGraph={() => undefined} />
  );
  async function settle(): Promise<void> {
    for (let tick = 0; tick < 8; tick += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  }
  // What a browser does for Enter on a focused button: the keydown, then the click it activates.
  async function enterOn(chip: HTMLElement): Promise<void> {
    await act(async () => {
      chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      chip.click();
    });
    await settle();
  }
  const firstRow = () => document.querySelector('[data-testid="subagents-drawer"] [role="treeitem"]');

  it("moves focus to the first tree row, also when the panel is already open and focus came back to the chip", async () => {
    held.view = thread();
    held.trees = { run_1: { subagents: [session("s_1", "finished"), session("s_2", "finished")], nodes: [] } };
    const page = await render(chatPage());
    const chip = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]');
    expect(chip, "a chip on the reply").not.toBeNull();
    chip!.focus();
    await enterOn(chip!);
    expect(document.querySelector('[data-testid="subagents-drawer"]')).not.toBeNull();
    expect(firstRow(), "a tree row").not.toBeNull();
    expect(document.activeElement, "focus on the first row after the first Enter").toBe(firstRow());
    // A person tabs back to the chip with the panel still open and presses Enter again: the panel is at the first row again.
    chip!.focus();
    expect(document.activeElement).toBe(chip);
    await enterOn(chip!);
    expect(document.activeElement, "focus left the chip").not.toBe(chip);
    expect(document.activeElement, "focus on the first row after Enter on the chip").toBe(firstRow());
  });
});
