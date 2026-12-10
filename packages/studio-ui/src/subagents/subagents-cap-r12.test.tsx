// @vitest-environment jsdom
// (c) The cap snippet shows the limit the refusal names, not a literal 40.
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

describe("the cap snippet names the configured limit", () => {
  const cap = (limit: string) => session("s_cap", "refused", `Subagent not started: 1 subagents are already running for this run, the limit is ${limit}. Wait for one to finish, or set maxConcurrent higher.`, "subagent_concurrency_limit");
  const snippetFor = async (refusal: StudioSubagent): Promise<string> => {
    held.trees = { run_2: { subagents: [session("s_ok", "finished"), refusal], nodes: [] } };
    const page = await render(drawer());
    return page.querySelector('code[data-testid="subagents-fix-snippet"]')?.textContent ?? "";
  };
  it("shows the limit from the refusal message", async () => {
    expect(await snippetFor(cap("7"))).toBe("new SubagentSupervisor({ maxConcurrent: 8 })");
  });
  it("shows the same for a limit of 1", async () => {
    expect(await snippetFor(cap("1"))).toBe("new SubagentSupervisor({ maxConcurrent: 2 })");
  });
  it("shows no made-up number when the message names none", async () => {
    const text = await snippetFor(session("s_cap", "refused", "Subagent not started: too many subagents.", "subagent_concurrency_limit"));
    expect(text).toContain("maxConcurrent");
    expect(text).not.toMatch(/\d/);
  });
});
