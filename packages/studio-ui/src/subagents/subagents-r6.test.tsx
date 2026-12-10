// @vitest-environment jsdom
// Round 6 of the subagent tree in Chat: a reply whose turn had a refused spawn says why, in one plain line under the
// reply ("Subagent not started: <reason>", the reason the trace records), with a link that opens the Subagents panel at
// that row. An approval card for a spawn the trace records as not started does not stay pending in the chat.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ subagents: [] as unknown[], nodes: [] as unknown[], reads: [] as string[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    held.reads.push(runId);
    return { runId, subagents: held.subagents, nodes: held.nodes };
  })
}));
// The card itself is DecisionCard's (its own tests); here only whether Chat offers it.
vi.mock("../interrupts/DecisionCard.js", () => ({
  DecisionCard: ({ interrupt }: { readonly interrupt: StudioInterrupt }) => <div data-testid="decision-card" data-id={interrupt.id} />
}));

const { SubagentChip } = await import("./subagent-chip.js");
const { ChatAsk } = await import("../chat/ChatAsk.js");

function node(id: string, status: StudioSubagent["status"], message: string | null = null): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: null, profileName: null, runtime: "shell", status, startedAt: null, endedAt: null,
    durationMs: null, exitCode: null, code: status === "refused" ? "subagent_concurrency_limit" : null, message, childRunId: null, outputPreview: null,
    outputRecorded: false, startedByTool: true, children: [] };
}
function toolCall(callId: string, toolName: string, status: "waiting" | "not-run" | "succeeded", error: string | null = null): StudioTraceNode {
  return { kind: "tool", seq: 1, at: "2026-11-24T10:00:00.000Z", call: { callId, toolName, source: "agent", tag: "destructive", status,
    startedAt: null, durationMs: null, progress: [], error, arguments: null } } as unknown as StudioTraceNode;
}
function wait(interruptId: string, decision: "approve" | "reject" | null, withdrawn = false): StudioTraceNode {
  return { kind: "wait", id: `wait:${interruptId}`, parentId: null, nodeId: "agent", occurrence: 1, waitKind: "tool", label: "subagent_session_start",
    decision, withdrawn } as unknown as StudioTraceNode;
}
const CAP = "Subagent not started: 1 subagents are already running for this run, the limit is 1. Wait for one to finish, or set maxConcurrent higher.";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.subagents = []; held.nodes = []; held.reads = [];
});

async function render(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

describe("a reply whose turn had a refused spawn says why under the reply", () => {
  it("SUBAGENT-NOT-STARTED-LINE shows the reason the trace records, once, and its link opens the panel at that row", async () => {
    held.subagents = [node("sess_a", "finished"), node("sess_b", "refused", CAP)];
    const opened: Array<[string, string | undefined]> = [];
    const page = await render(<SubagentChip runId="run_7" status="succeeded" onOpen={(runId, focus) => opened.push([runId, focus])} reasonLine />);
    expect(page.querySelector('[data-testid="subagent-chip"]')!.textContent).toBe("2 subagents · 1 refused");
    const line = page.querySelectorAll('[data-testid="subagent-not-started"]');
    expect(line).toHaveLength(1);
    expect(line[0]!.querySelector('[data-testid="subagent-not-started-reason"]')!.textContent).toBe(CAP.replace("1 subagents are", "1 subagent is"));
    const link = line[0]!.querySelector<HTMLButtonElement>('[data-testid="subagent-not-started-open"]');
    expect(link!.textContent).toBe("Show in Subagents");
    await act(async () => { link!.click(); });
    expect(opened).toEqual([["run_7", "sess_b"]]);
  });

  it("SUBAGENT-NOT-STARTED-PREFIX words a recorded message that does not say it as a plain sentence", async () => {
    held.subagents = [node("sess_b", "refused", "Refused: this agent may not start more than 1 subagent per turn.")];
    const page = await render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} reasonLine />);
    expect(page.querySelector('[data-testid="subagent-not-started-reason"]')!.textContent)
      .toBe("Subagent not started: this agent may not start more than 1 subagent per turn.");
  });

  it("SUBAGENT-NOT-STARTED-REJECTED gives a rejected spawn call's reason, and its link opens the panel", async () => {
    held.nodes = [toolCall("call_1", "subagent_session_start", "not-run", JSON.stringify({ approval: "rejected", reason: "not allowed by policy" }))];
    const opened: Array<[string, string | undefined]> = [];
    const page = await render(<SubagentChip runId="run_7" status="succeeded" onOpen={(runId, focus) => opened.push([runId, focus])} reasonLine />);
    expect(page.querySelector('[data-testid="subagent-not-started-reason"]')!.textContent).toBe("Subagent not started: not allowed by policy");
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="subagent-not-started-open"]')!.click(); });
    expect(opened).toEqual([["run_7", undefined]]);
    await act(async () => { root!.unmount(); }); root = undefined;
    // With sessions in the panel, the call has no row there to lead to: the line stands without the link.
    held.subagents = [node("sess_a", "finished")];
    const mixed = await render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} reasonLine />);
    expect(mixed.querySelector('[data-testid="subagent-not-started-reason"]')!.textContent).toBe("Subagent not started: not allowed by policy");
    expect(mixed.querySelector('[data-testid="subagent-not-started-open"]')).toBeNull();
  });

  it("SUBAGENT-NOT-STARTED-NONE shows no line without a refusal, nor on the Graph turn header (no reasonLine)", async () => {
    held.subagents = [node("sess_a", "finished")];
    const plain = await render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} reasonLine />);
    expect(plain.querySelector('[data-testid="subagent-chip"]')!.textContent).toBe("1 subagent");
    expect(plain.querySelector('[data-testid="subagent-not-started"]')).toBeNull();
    await act(async () => { root!.unmount(); }); root = undefined;
    held.subagents = [node("sess_b", "refused", CAP)];
    const header = await render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} />);
    expect(header.querySelector('[data-testid="subagent-chip"]')).not.toBeNull();
    expect(header.querySelector('[data-testid="subagent-not-started"]')).toBeNull();
  });
});

function ask(callId: string, toolName = "subagent_session_start"): StudioInterrupt {
  return { id: `int_${callId}`, runId: "run_7", threadId: "thr_1", entryId: "capped", workflowId: "capped", kind: "tool", nodeId: "agent", label: null,
    key: `ap_${callId}`, checkpointId: "cp_1", reason: "Approve this tool call.", input: { profileId: "sleeper", task: "Long task 1" }, answerSchema: null,
    breakpoint: null, tool: { toolName, callId, inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"], status: "pending",
    createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z", expiresAt: null, resolution: null } as unknown as StudioInterrupt;
}

describe("an approval card for a spawn that did not start does not stay pending in the chat", () => {
  it("CHAT-ASK-SPAWN-NOT-STARTED folds the card to its not-started state once the trace records its wait as rejected", async () => {
    held.nodes = [toolCall("call_2", "subagent_session_start", "not-run", JSON.stringify({ approval: "rejected", reason: "not allowed by policy" })), wait("int_call_2", "reject")];
    const page = await render(<ChatAsk ask={ask("call_2")} agent="capped" />);
    expect(page.querySelector('[data-testid="decision-card"]')).toBeNull();
    const folded = page.querySelector('[data-testid="decision-not-started"]');
    expect(folded).not.toBeNull();
    expect(folded!.textContent).toBe("subagent_session_start not started: not allowed by policy");
  });

  it("CHAT-ASK-SPAWN-WAITING offers the card while the trace records the call as waiting (or has not recorded it)", async () => {
    held.nodes = [toolCall("call_3", "subagent_session_start", "waiting"), wait("int_call_3", null),
      toolCall("call_2", "subagent_session_start", "not-run", "refused"), wait("int_call_2", "reject")];
    const page = await render(<ChatAsk ask={ask("call_3")} agent="capped" />);
    expect(page.querySelector('[data-testid="decision-card"]')!.getAttribute("data-id")).toBe("int_call_3");
    expect(page.querySelector('[data-testid="decision-not-started"]')).toBeNull();
  });

  it("CHAT-ASK-SPAWN-REUSED-ID keeps a new ask's card when an earlier rejected call had the same call id", async () => {
    // A provider without call ids gets tool_0 on every turn: the trace keeps the earlier call's not-run row under that id.
    held.nodes = [toolCall("tool_0", "subagent_session_start", "not-run", "refused"), wait("int_old", "reject"), wait("int_tool_0", null)];
    const page = await render(<ChatAsk ask={ask("tool_0")} agent="capped" />);
    expect(page.querySelector('[data-testid="decision-card"]')!.getAttribute("data-id")).toBe("int_tool_0");
    expect(page.querySelector('[data-testid="decision-not-started"]')).toBeNull();
  });

  it("CHAT-ASK-OTHER-TOOL offers another tool's card as it is, without reading the trace", async () => {
    held.nodes = [toolCall("call_4", "write_file", "not-run", "refused")];
    const page = await render(<ChatAsk ask={ask("call_4", "write_file")} agent="capped" />);
    expect(page.querySelector('[data-testid="decision-card"]')!.getAttribute("data-id")).toBe("int_call_4");
    expect(held.reads).toEqual([]);
  });
});
