// @vitest-environment jsdom
// Round 12: a waiting spawn approval says when a second spawn call from the same completion is queued behind it. Studio asks
// one approval at a time, so the second call has no tool node yet; the trace records it only in the model call's planned
// tool calls. Component test with the trace tree mocked from a tree read in the browser: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioTraceNode } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ nodes: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({ runId, subagents: [], nodes: held.nodes }))
}));

const { SubagentSpawnAsk } = await import("./subagent-chip.js");

const SPAWN = "subagent_session_start";
function model(calls: ReadonlyArray<{ id: string; name: string }>): StudioTraceNode {
  return { kind: "model", id: "model_run_1_0", parentId: "step:lead:1", nodeId: "lead", occurrence: 1, status: "succeeded",
    call: { callId: "model_run_1_0", model: "my-model", turn: 0, toolCalls: calls, content: null } } as unknown as StudioTraceNode;
}
function tool(callId: string, status: string, toolName = SPAWN): StudioTraceNode {
  return { kind: "tool", id: `tool:${callId}`, parentId: "step:lead:1", nodeId: "lead", occurrence: 1, status,
    call: { callId, toolName, source: "model", tag: "destructive", status, startedAt: null, durationMs: null, progress: [], error: null, arguments: null } } as unknown as StudioTraceNode;
}
const wait = { kind: "wait", id: "wait:int_1", parentId: null, nodeId: "lead", occurrence: 1, status: "waiting", waitKind: "tool", label: SPAWN,
  decision: null, withdrawn: false } as unknown as StudioTraceNode;

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; held.nodes = [];
});
async function render(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<SubagentSpawnAsk runId="run_7" interruptId="int_1" toolName={SPAWN} callId="call_1" card={<div data-testid="card">Approve</div>} />);
  });
  await act(async () => { await Promise.resolve(); });
  return host;
}
const hint = (page: HTMLElement) => page.querySelector('[data-testid="spawn-queued-hint"]');

describe("the hint under a waiting spawn approval", () => {
  it("SPAWN-QUEUED-SHOWN says another spawn call from this turn is queued when the model planned a second one with no tool node yet", async () => {
    held.nodes = [model([{ id: "call_1", name: SPAWN }, { id: "call_2", name: SPAWN }]), tool("call_1", "waiting"), wait];
    const page = await render();
    expect(page.querySelector('[data-testid="card"]')).not.toBeNull();
    expect(hint(page)?.textContent).toBe("Another spawn call from this turn is queued behind this one.");
  });

  it("SPAWN-QUEUED-ONE shows no hint when the turn has one spawn call", async () => {
    held.nodes = [model([{ id: "call_1", name: SPAWN }]), tool("call_1", "waiting"), wait];
    const page = await render();
    expect(page.querySelector('[data-testid="card"]')).not.toBeNull();
    expect(hint(page)).toBeNull();
    expect(page.textContent).not.toContain("queued");
  });

  it("SPAWN-QUEUED-OTHER-TOOL shows no hint when the second planned call is not a spawn tool", async () => {
    held.nodes = [model([{ id: "call_1", name: SPAWN }, { id: "call_2", name: "read_file" }]), tool("call_1", "waiting"), wait];
    expect(hint(await render())).toBeNull();
  });

  it("SPAWN-QUEUED-RAN shows no hint when the other spawn call already has run", async () => {
    held.nodes = [model([{ id: "call_1", name: SPAWN }, { id: "call_2", name: SPAWN }]), tool("call_2", "succeeded"), tool("call_1", "waiting"), wait];
    expect(hint(await render())).toBeNull();
  });
});
