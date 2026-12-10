// @vitest-environment jsdom
// Round 7 of the subagent tree in Chat: the conversation's Subagents panel lists every turn's subagents, latest turn
// first; a spawn the person rejected keeps a "You rejected <tool>" card and the empty panel does not point at Studio's
// hooks for it; a refusal about one running subagent reads in the singular.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ trees: {} as Record<string, { subagents: unknown[]; nodes: unknown[] }>, reads: [] as string[], fail: new Set<string>(),
  hold: new Map<string, Promise<void>>() }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    held.reads.push(runId);
    await held.hold.get(runId);
    if (held.fail.has(runId)) throw new Error("the trace is not served");
    const tree = held.trees[runId] ?? { subagents: [], nodes: [] };
    return { runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: tree.subagents, nodes: tree.nodes };
  })
}));
vi.mock("../interrupts/DecisionCard.js", () => ({
  DecisionCard: ({ interrupt }: { readonly interrupt: StudioInterrupt }) => <div data-testid="decision-card" data-id={interrupt.id} />
}));

const view = await import("./SubagentsView.js");
const rows = await import("./subagent-rows.js");
const { SubagentChip } = await import("./subagent-chip.js");
const chatAsk = await import("../chat/ChatAsk.js");

function node(id: string, status: StudioSubagent["status"], message: string | null = null): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: `Task of ${id}`, profileName: "Reviewer", runtime: "shell", status,
    startedAt: status === "refused" ? null : "2026-11-24T10:00:01.000Z", endedAt: null, durationMs: null, exitCode: null,
    code: status === "refused" ? "subagent_concurrency_limit" : null, message, childRunId: null, outputPreview: null, outputRecorded: false,
    startedByTool: true, children: [] };
}
function toolCall(callId: string, status: "waiting" | "not-run" | "succeeded", error: string | null = null): StudioTraceNode {
  return { kind: "tool", id: `tool:${callId}`, seq: 1, at: "2026-11-24T10:00:00.000Z", call: { callId, toolName: "subagent_session_start", source: "model",
    tag: "destructive", status, startedAt: null, durationMs: null, progress: [], error, arguments: null } } as unknown as StudioTraceNode;
}
function wait(interruptId: string, decision: "approve" | "reject" | null): StudioTraceNode {
  return { kind: "wait", id: `wait:${interruptId}`, parentId: null, nodeId: "agent", occurrence: 1, waitKind: "tool", label: "subagent_session_start",
    decision, withdrawn: false } as unknown as StudioTraceNode;
}
function spawnAsk(id: string, status: "pending" | "resolved", decision: "approve" | "reject" | null = null, reason: string | null = null): StudioInterrupt {
  return {
    id, runId: "run_2", threadId: "thread_1", entryId: "lead", workflowId: "lead", kind: "tool", nodeId: "agent", label: "subagent_session_start", key: id,
    checkpointId: "cp", reason: "destructive", input: {}, answerSchema: null, breakpoint: null,
    tool: { toolName: "subagent_session_start", callId: `call_${id}`, inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"],
    status, createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:02.000Z", expiresAt: null,
    resolution: decision === null ? null : { decision, reason, answer: null, actor: "local", resolvedAt: "2026-11-24T10:00:02.000Z", receiptId: "rcpt_1" }
  } as StudioInterrupt;
}
const NO_HANDLER = JSON.stringify({ approval: "rejected", reason: "Tool approval is required, but no approval handler is configured." });
const CAP = "Subagent not started: 1 subagents are already running for this run, the limit is 1. Wait for one to finish, or set maxConcurrent higher.";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.trees = {}; held.reads = []; held.fail = new Set(); held.hold = new Map();
});

async function render(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
  return host;
}

describe("the conversation's Subagents panel", () => {
  it("lists each turn's subagents grouped by turn, a turn with a running subagent first, and skips turns with none", async () => {
    held.trees = {
      run_1: { subagents: [node("sess_old", "running")], nodes: [] },
      run_2: { subagents: [], nodes: [] },
      run_3: { subagents: [node("sess_new", "finished")], nodes: [] }
    };
    const turns = [{ runId: "run_3", label: "Turn 3", status: "succeeded" }, { runId: "run_2", label: "Turn 2", status: "succeeded" }, { runId: "run_1", label: "Turn 1", status: "succeeded" }];
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={turns} />);
    const groups = [...page.querySelectorAll('[data-testid="subagents-turn"]')];
    expect(groups.map((group) => group.getAttribute("data-run-id"))).toEqual(["run_1", "run_3"]);
    expect(groups.map((group) => group.querySelector("h3")!.textContent)).toEqual(["Turn 1", "Turn 3"]);
    expect(groups[0]!.querySelector('[data-testid="subagent-row"]')!.getAttribute("data-status")).toBe("running");
    expect(page.textContent).not.toContain("This run started no subagents.");
  });

  it("focuses the latest turn's first row when it opens, with no subagent running", async () => {
    held.trees = { run_1: { subagents: [node("sess_old", "finished")], nodes: [] }, run_2: { subagents: [node("sess_new", "finished")], nodes: [] } };
    const turns = [{ runId: "run_2", label: "Turn 2", status: "succeeded" }, { runId: "run_1", label: "Turn 1", status: "succeeded" }];
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={turns} />);
    expect(page.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLElement).getAttribute("data-id")).toBe("sess_new");
  });

  it("says so when no turn of the conversation started a subagent", async () => {
    const turns = [{ runId: "run_2", label: "Turn 2", status: "succeeded" }, { runId: "run_1", label: "Turn 1", status: "succeeded" }];
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={turns} />);
    expect(page.querySelector('[data-testid="subagents-turn"]')).toBeNull();
    expect(page.querySelector('[data-testid="subagents-empty"]')!.textContent).toContain("No turn of this conversation started a subagent.");
  });

  it("lists a chat's turns for the panel latest first, each named by its turn number and what was asked", () => {
    const turns = view.conversationSubagentTurns([
      { role: "user", turn: "t1", text: "Review the first pull request please" },
      { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Started", error: null, toolCalls: [] },
      { role: "user", turn: "t2", text: "And the second" },
      { role: "agent", turn: "t2", runId: "run_2", status: "running", text: "", error: null, toolCalls: [] }
    ] as unknown as Parameters<typeof view.conversationSubagentTurns>[0]);
    expect(turns).toEqual([
      { runId: "run_2", label: "Turn 2: And the second", status: "running" },
      { runId: "run_1", label: "Turn 1: Review the first pull request please", status: "succeeded" }
    ]);
  });
});

describe("a spawn the person rejected", () => {
  it("counts a spawn call the person rejected apart from one no approval hook could answer", () => {
    const rejected = rows.subagentSpawnCallsNotAllowed([toolCall("c1", "not-run", JSON.stringify({ approval: "rejected", reason: "not today" })), wait("c1", "reject")]);
    expect(rejected).toMatchObject({ count: 1, rejected: 1 });
    const noHook = rows.subagentSpawnCallsNotAllowed([toolCall("c2", "not-run", NO_HANDLER)]);
    expect(noHook.count).toBe(1);
    expect(noHook.rejected ?? 0).toBe(0);
  });

  it("the empty panel says the person rejected it and does not point at Studio's hooks", async () => {
    held.trees = { run_2: { subagents: [], nodes: [toolCall("c1", "not-run", JSON.stringify({ approval: "rejected", reason: "not today" })), wait("c1", "reject")] } };
    const page = await render(<view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_2" run={undefined} threadId="thread_1" focus={undefined} />);
    const empty = page.querySelector('[data-testid="subagents-empty"]')!.textContent!;
    expect(empty).toContain("You rejected 1 spawn call: not today");
    expect(empty).not.toContain("Studio's hooks");
  });

  it("the empty panel keeps the hooks hint where no approval hook could answer", async () => {
    held.trees = { run_2: { subagents: [], nodes: [toolCall("c2", "not-run", NO_HANDLER)] } };
    const page = await render(<view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_2" run={undefined} threadId="thread_1" focus={undefined} />);
    expect(page.querySelector('[data-testid="subagents-empty"]')!.textContent).toContain("Studio's hooks");
  });

  it("finds the latest rejected spawn ask of the reply shown once it is decided", () => {
    const earlier = { ...spawnAsk("a2", "resolved", "approve"), resolution: { decision: "approve", reason: null, answer: null, actor: "local",
      resolvedAt: "2026-11-24T10:00:01.000Z", receiptId: "rcpt_0" } } as StudioInterrupt;
    const known = { a1: spawnAsk("a1", "resolved", "reject", "not today"), a2: earlier };
    expect(chatAsk.decidedSpawnAsk(known, "thread_1", "run_2")?.id).toBe("a1");
    expect(chatAsk.decidedSpawnAsk(known, "thread_1", "run_9")).toBeUndefined();
    expect(chatAsk.decidedSpawnAsk({ a3: spawnAsk("a3", "pending") }, "thread_1", "run_2")).toBeUndefined();
  });

  it("keeps a You rejected card in the chat after the ask is decided", async () => {
    const page = await render(<chatAsk.ChatSpawnDecided ask={spawnAsk("a1", "resolved", "reject", "not today")} />);
    expect(page.querySelector('[data-testid="decision-rejected"]')!.textContent).toBe("You rejected subagent_session_start");
    expect(page.querySelector('[data-testid="decision-not-started"]')!.textContent).toBe("subagent_session_start not started: not today");
  });

  it("the folded ask card says You rejected when the trace records the person's rejection", async () => {
    held.trees = { run_2: { subagents: [], nodes: [toolCall("call_a1", "not-run", JSON.stringify({ approval: "rejected", reason: "not today" })), wait("a1", "reject")] } };
    const page = await render(<chatAsk.ChatAsk ask={spawnAsk("a1", "pending")} agent="lead" />);
    expect(page.querySelector('[data-testid="decision-rejected"]')!.textContent).toBe("You rejected subagent_session_start");
  });
});

describe("a refusal about one running subagent", () => {
  it("reads in the singular", () => {
    expect(rows.subagentMessageWords(CAP))
      .toBe("Subagent not started: 1 subagent is already running for this run, the limit is 1. Wait for one to finish, or set maxConcurrent higher.");
    expect(rows.subagentMessageWords("Subagent not started: 2 subagents are already running for this run, the limit is 2."))
      .toBe("Subagent not started: 2 subagents are already running for this run, the limit is 2.");
  });

  it("the line under a reply and the panel's row read in the singular", async () => {
    held.trees = { run_7: { subagents: [node("sess_b", "refused", CAP)], nodes: [] } };
    const line = await render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} reasonLine />);
    expect(line.querySelector('[data-testid="subagent-not-started-reason"]')!.textContent).toContain("1 subagent is already running");
    expect(line.querySelector('[data-testid="subagent-chip"]')!.getAttribute("title")).toContain("1 subagent is already running");
    await act(async () => { root!.unmount(); });
    host!.remove(); root = undefined; host = undefined;
    const panel = await render(<view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_7" run={undefined} threadId="thread_1" focus={undefined} />);
    expect(panel.querySelector(".subagent-message")!.textContent).toContain("1 subagent is already running");
  });
});

describe("the conversation's Subagents panel while the conversation goes on", () => {
  const turn = (runId: string, label: string) => ({ runId, label, status: "succeeded" });

  it("a turn added while the panel is open leaves the shown groups and focus as they are", async () => {
    held.trees = { run_1: { subagents: [node("sess_old", "running")], nodes: [] } };
    const props = { close: () => undefined, entryId: "lead", threadId: "thread_1" };
    const page = await render(<view.ConversationSubagentsDrawer {...props} turns={[turn("run_1", "Turn 1")]} />);
    const box = document.createElement("textarea");
    document.body.append(box);
    box.focus();
    let release = () => undefined as void;
    held.hold.set("run_2", new Promise<void>((resolve) => { release = resolve; }));
    held.trees.run_2 = { subagents: [node("sess_new", "finished")], nodes: [] };
    await act(async () => { root!.render(<view.ConversationSubagentsDrawer {...props} turns={[turn("run_2", "Turn 2"), turn("run_1", "Turn 1")]} />); });
    expect(page.querySelectorAll('[data-testid="subagents-turn"]')).toHaveLength(1);
    expect(page.textContent).not.toContain("Reading the subagents");
    await act(async () => { release(); await Promise.resolve(); });
    for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
    expect([...page.querySelectorAll('[data-testid="subagents-turn"]')].map((group) => group.getAttribute("data-run-id"))).toEqual(["run_2", "run_1"]);
    expect(document.activeElement).toBe(box);
    box.remove();
  });

  it("focuses the latest turn that has rows, not a later turn whose spawn was only rejected", async () => {
    held.trees = {
      run_1: { subagents: [node("sess_old", "finished")], nodes: [] },
      run_2: { subagents: [], nodes: [toolCall("c1", "not-run", JSON.stringify({ approval: "rejected", reason: "not today" })), wait("c1", "reject")] }
    };
    await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={[turn("run_2", "Turn 2"), turn("run_1", "Turn 1")]} />);
    expect((document.activeElement as HTMLElement).getAttribute("data-id")).toBe("sess_old");
  });

  it("with no rows in any turn, focus goes to the panel's title", async () => {
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={[turn("run_1", "Turn 1")]} />);
    expect(document.activeElement).toBe(page.querySelector("h2"));
  });

  it("says it read only the latest turns of a long conversation", async () => {
    const messages = Array.from({ length: 25 }, (_, at) => [
      { role: "user", turn: `t${at}`, text: `Question ${at + 1}` },
      { role: "agent", turn: `t${at}`, runId: `run_${at + 1}`, status: "succeeded", text: "Done", error: null, toolCalls: [] }
    ]).flat();
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" messages={messages as unknown as Parameters<typeof view.conversationSubagentTurns>[0]} />);
    expect(page.querySelector('[data-testid="subagents-empty"]')!.textContent).toContain("None of the latest 20 turns of this conversation started a subagent.");
  });

  it("says once why it could not read the subagents when no turn could be read", async () => {
    held.fail = new Set(["run_1", "run_2"]);
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={[turn("run_2", "Turn 2"), turn("run_1", "Turn 1")]} />);
    expect(page.querySelectorAll('[data-testid="subagents-turn"]')).toHaveLength(0);
    expect(page.querySelectorAll('[data-testid="subagents-failed"]')).toHaveLength(1);
    expect(page.querySelector('[data-testid="subagents-failed"]')!.textContent).toBe("Couldn't read the subagents: the trace is not served");
  });

  it("a later approval of a spawn in the same reply replaces the You rejected card", () => {
    const later = { ...spawnAsk("a2", "resolved", "approve"), updatedAt: "2026-11-24T10:00:05.000Z",
      resolution: { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: "2026-11-24T10:00:05.000Z", receiptId: "rcpt_2" } } as StudioInterrupt;
    expect(chatAsk.decidedSpawnAsk({ a1: spawnAsk("a1", "resolved", "reject", "not today"), a2: later }, "thread_1", "run_2")).toBeUndefined();
  });
});
