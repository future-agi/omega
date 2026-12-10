// @vitest-environment jsdom
// Deterministic DOM interactions; provider calls and setting writes are mocked.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCallTryRequest, StudioCallTryResult, StudioModelCall, StudioTraceModelCall } from "@omega/studio-protocol/client";
import { startingRun } from "../run/run-model.js";
import { TryCallView, type TryCallViewProps } from "./TryCallView.js";

const fixture = vi.hoisted(() => ({ send: vi.fn(), keep: vi.fn(), rerun: vi.fn(),
  connection: { call: <T,>(request: (api: unknown) => T): T => request({}) }
}));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  getPrices: async () => ({ prices: [] }),
  tryRunCall: (_api: unknown, runId: string, callId: string, request: StudioCallTryRequest) => fixture.send(runId, callId, request)
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: fixture.connection }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({}) }));
vi.mock("./useTrySettings.js", () => ({ useTrySettings: () => ({
  plan: { state: "none", why: "No rerun in this fixture" }, busy: false,
  useForNewTurns: fixture.keep, rerun: fixture.rerun
}) }));
vi.mock("../story/step-rows.js", () => ({ nodeTitle: (_graph: unknown, id: string) => id }));
vi.mock("../render/SafeText.js", () => ({ SafeText: ({ value }: { value: string }) => <div>{value}</div> }));

const recorded: StudioModelCall = {
  callId: "call-a", model: "synthetic-model", turn: 1, startedAt: "2026-01-01T00:00:00.000Z", durationMs: 100,
  usage: null, costUsd: null, toolCalls: [],
  content: { promptSource: "transcript", response: "Original answer", prompt: [
    { role: "system", content: "Be helpful" },
    { role: "user", content: "Earlier question" },
    { role: "assistant", content: "Earlier answer" },
    { role: "assistant", content: "Looking up", toolCalls: [{ id: "tool-1", name: "lookup" }] },
    { role: "tool", content: "Tool result", toolCallId: "tool-1" },
    { role: "user", content: "Picture [image]" },
    { role: "assistant", content: "Partial answer", truncated: true },
    { role: "user", content: "Final question" }
  ] }
};
const result: StudioCallTryResult = {
  runId: "run", callId: recorded.callId, nodeId: "answer", model: recorded.model, temperature: null,
  tools: [], messages: 8, changed: ["messages"], startedAt: "2026-01-01T00:00:00.000Z", durationMs: 100,
  usage: null, costUsd: null, reply: "Synthetic answer", plannedToolCalls: []
};
function trace(call: StudioModelCall): StudioTraceModelCall {
  return {
    id: call.callId, kind: "model", nodeId: "answer", parentId: null, occurrence: 1, status: "succeeded",
    startedAt: call.startedAt, endedAt: call.startedAt, durationMs: 100, offsetMs: 0, call,
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
    cost: { usd: null, pricedCalls: 0, unpriced: [] }
  };
}
const second: StudioModelCall = { ...recorded, callId: "call-b", content: { ...recorded.content!, prompt: [
  { role: "system", content: "Second instructions" }, { role: "user", content: "Second earlier question" },
  { role: "assistant", content: "Second earlier answer" }, { role: "user", content: "Second final question" }
] } };
const props: TryCallViewProps = {
  run: startingRun("run"), entryId: "entry", agent: "Agent", nodeId: "answer", stepName: "Answer",
  calls: [trace(recorded), trace(second)], index: 0, pick: () => undefined, close: () => undefined,
  openRun: undefined, graph: undefined, settable: true,
  start: { runId: "run", callId: recorded.callId, nodeId: "answer", model: recorded.model,
    temperature: null, tools: [], allowedTools: [], setting: { preset: null, config: {}, rebuilt: false } }
};

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.send.mockReset().mockResolvedValue(result);
  fixture.keep.mockReset(); fixture.rerun.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render(value: TryCallViewProps = props): Promise<void> {
  await act(async () => root.render(<TryCallView {...value} />));
}
function field(id: string): HTMLTextAreaElement {
  const element = host.querySelector<HTMLTextAreaElement>(`textarea[data-testid="${id}"]`);
  expect(element, `editable field ${id}`).not.toBeNull();
  return element!;
}
async function change(element: HTMLTextAreaElement | HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function run(): Promise<void> {
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="try-call-run"]')!.click());
}

// The recorded prompt with its cut message kept whole: a try that sends messages is refused while any message is cut.
const wholeCall: StudioModelCall = { ...recorded, content: { ...recorded.content!, prompt: recorded.content!.prompt.map(({ truncated: _cut, ...message }) => message) } };
const wholeProps: TryCallViewProps = { ...props, calls: [trace(wholeCall), trace(second)] };

describe("Earlier context editors", () => {
  it("labels user and assistant text editors as trial-only and leaves tools and unsupported text read-only", async () => {
    await render();
    expect(field("try-call-context-1").labels?.[0]?.textContent).toContain("Earlier user message 2 (trial-only)");
    expect(field("try-call-context-2").labels?.[0]?.textContent).toContain("Earlier assistant message 3 (trial-only)");
    const rows = [...host.querySelectorAll('[data-testid="try-call-others"] li')];
    expect(rows).toHaveLength(6);
    for (const row of rows.slice(2)) {
      expect(row.querySelector("textarea")).toBeNull();
      expect(row.textContent).toContain("read-only");
    }
    expect(rows[2]?.textContent).toContain("Called lookup");
    expect(rows[3]?.textContent).toContain("Tool result");
    expect(host.textContent).toContain("not saved in reusable settings");
  });

  it("sends edited earlier messages without touching the final user or tool associations and cannot keep context alone", async () => {
    await render(wholeProps);
    await change(field("try-call-context-1"), "Different context");
    await change(field("try-call-context-2"), "");
    expect(field("try-call-user").value).toBe("Final question");
    expect(field("try-call-user").labels?.[0]?.textContent).not.toContain("changed");
    await run();
    expect(fixture.send).toHaveBeenLastCalledWith("run", "call-a", { messages: recorded.content!.prompt.map((message, index) => {
      const { truncated: _truncated, ...sent } = message;
      return index === 1 ? { ...sent, content: "Different context" } : index === 2 ? { ...sent, content: "" } : sent;
    }) });
    expect(host.querySelector('[data-testid="try-call-keep"]')).toBeNull();
    expect(fixture.keep).not.toHaveBeenCalled();
  });

  it("keeps only persistent changes when context and agent settings are changed together", async () => {
    await render(wholeProps);
    await change(field("try-call-context-1"), "Not reusable");
    await change(field("try-call-system"), "Be brief");
    await run();
    expect(host.querySelector('[data-testid="try-call-setting-note"]')?.textContent).toContain("trial-only");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="try-call-keep"]')!.click());
    expect(fixture.keep).toHaveBeenCalledWith({ instructions: "Be brief" });
  });

  it("sends an empty request when untouched or reverted", async () => {
    await render(); await run();
    expect(fixture.send).toHaveBeenLastCalledWith("run", "call-a", {});
    await change(field("try-call-context-1"), "Different context");
    await change(field("try-call-context-1"), "Earlier question");
    await run();
    expect(fixture.send).toHaveBeenLastCalledWith("run", "call-a", {});
  });

  it("keeps edits across the same call reread but resets them when another recorded call is selected", async () => {
    await render();
    await change(field("try-call-context-1"), "Only for the first call");
    await render({ ...props, calls: [...props.calls], start: { ...props.start } });
    expect(field("try-call-context-1").value).toBe("Only for the first call");
    await render({ ...props, index: 1, start: { ...props.start, callId: second.callId } });
    expect(field("try-call-context-1").value).toBe("Second earlier question");
    expect(field("try-call-context-2").value).toBe("Second earlier answer");
    await run();
    expect(fixture.send).toHaveBeenLastCalledWith("run", "call-b", {});
    await render(props);
    expect(field("try-call-context-1").value).toBe("Earlier question");
  });
});

describe("Cut system and user messages", () => {
  const cutCall = (which: "system" | "user"): StudioModelCall => ({ ...recorded, callId: "call-cut", content: { ...recorded.content!, prompt: [
    { role: "system", content: "Instructions that were cut", ...(which === "system" ? { truncated: true } : {}) },
    { role: "user", content: "Final question that was cut", ...(which === "user" ? { truncated: true } : {}) }
  ] } });
  const cutProps = (which: "system" | "user"): TryCallViewProps => ({ ...props, calls: [trace(cutCall(which))], start: { ...props.start, callId: "call-cut" } });

  it.each([["system", "try-call-system"], ["user", "try-call-user"]] as const)("shows a cut %s message as read-only and says it was cut", async (which, id) => {
    await render(cutProps(which));
    expect(host.querySelector(`textarea[data-testid="${id}"]`)).toBeNull();
    const note = host.querySelector(`[data-testid="${id}-cut"]`);
    expect(note?.textContent).toContain("Cut: longer than Studio keeps");
    expect(host.querySelector('button[disabled]')).toBeNull();
  });

  it("refuses a try that sends messages while an earlier message is cut, and says so", async () => {
    await render();
    await change(field("try-call-system"), "Be brief");
    expect(host.querySelector(".form-problem")?.textContent).toContain("Studio cut an earlier message");
  });

  it("keeps an uncut system message editable", async () => {
    await render(cutProps("user"));
    expect(field("try-call-system").value).toBe("Instructions that were cut");
  });
});
