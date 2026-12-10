// @vitest-environment jsdom
// Tree round 10 (g3): the cap snippet copies the change (the named limit plus one), and a reply's subagent chip after a
// person's own rejection of a spawn says what the chat's decided card says ("You rejected the spawn"), its tooltip too;
// a spawn refused by the runtime or for lack of a hook keeps "not started". Component tests with the trace tree mocked:
// not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ subagents: [] as unknown[], nodes: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({ runId, subagents: held.subagents, nodes: held.nodes }))
}));

const { SubagentChip, subagentChipWords, subagentChipTitle } = await import("./subagent-chip.js");
const { subagentCapSnippet } = await import("./subagent-fix-snippet.js");

function toolCall(callId: string, error: string | null): StudioTraceNode {
  return { kind: "tool", seq: 1, at: "2026-11-24T10:00:00.000Z", call: { callId, toolName: "subagent_session_start", source: "agent", tag: "destructive",
    status: "not-run", startedAt: null, durationMs: null, progress: [], error, arguments: null } } as unknown as StudioTraceNode;
}
function wait(interruptId: string): StudioTraceNode {
  return { kind: "wait", id: `wait:${interruptId}`, parentId: null, nodeId: "agent", occurrence: 1, waitKind: "tool", label: "subagent_session_start",
    decision: "reject", withdrawn: false } as unknown as StudioTraceNode;
}
function session(id: string): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: null, profileName: null, runtime: "shell", status: "finished", startedAt: "2026-11-24T10:00:00.000Z",
    endedAt: "2026-11-24T10:00:01.000Z", durationMs: 1000, exitCode: 0, code: null, message: null, childRunId: null, outputPreview: null, outputRecorded: false,
    startedByTool: true, children: [] } as unknown as StudioSubagent;
}
const REJECTED = JSON.stringify({ approval: "rejected", reason: "not allowed by policy" });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.subagents = []; held.nodes = [];
});
async function chip(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} reasonLine />); });
  await act(async () => { await Promise.resolve(); });
  const button = host.querySelector<HTMLElement>('[data-testid="subagent-chip"]');
  expect(button).not.toBeNull();
  return button!;
}

describe("TR10 FIX 4: the cap snippet copies the change", () => {
  it("TR10-CAP-PLUS-ONE reads maxConcurrent: 2 for a refusal that names the limit 1", () => {
    expect(subagentCapSnippet("Subagent not started: 1 subagents are already running for this run, the limit is 1. Wait for one to finish, or set maxConcurrent higher."))
      .toBe("new SubagentSupervisor({ maxConcurrent: 2 })");
  });
  it("TR10-CAP-PLUS-ONE-7 reads maxConcurrent: 8 for the limit 7", () => {
    expect(subagentCapSnippet("the limit is 7.")).toBe("new SubagentSupervisor({ maxConcurrent: 8 })");
  });
  it("TR10-CAP-NO-LIMIT names, in a comment, that the value goes higher than the current one when no limit is named", () => {
    const text = subagentCapSnippet("Subagent not started: too many subagents.");
    expect(text).toContain("maxConcurrent");
    expect(text).toMatch(/\/\*[^*]*higher than the current[^*]*\*\//);
    expect(text).not.toMatch(/\d/);
    expect(subagentCapSnippet(null)).toBe(text);
  });
});

describe("TR10 FIX 7: the chip after a person's own rejection", () => {
  it("TR10-CHIP-REJECTED reads You rejected the spawn, not 1 subagent not started", async () => {
    held.nodes = [toolCall("call_1", REJECTED), wait("int_call_1")];
    const button = await chip();
    expect(button.textContent).toBe("You rejected the spawn");
    expect(button.textContent).not.toContain("not started");
  });

  it("TR10-CHIP-REJECTED-TITLE gives a tooltip that agrees: the spawn you rejected and the reason, no Not started", async () => {
    held.nodes = [toolCall("call_1", REJECTED), wait("int_call_1")];
    const button = await chip();
    expect(button.title).toBe("Show the spawn you rejected (Alt+S). Rejected by you: not allowed by policy");
    expect(button.title).not.toContain("did not start");
    expect(button.title).not.toContain("Not started");
  });

  it("TR10-CHIP-REJECTED-WORDS counts several rejections and a rejection beside started subagents", () => {
    expect(subagentChipWords({ total: 0, refused: 0, notStarted: 2, rejected: 2 })).toBe("You rejected 2 spawns");
    expect(subagentChipWords({ total: 2, refused: 0, notStarted: 1, rejected: 1 })).toBe("2 subagents · 1 rejected by you");
    expect(subagentChipWords({ total: 0, refused: 0, notStarted: 2, rejected: 1 })).toBe("1 subagent not started · 1 rejected by you");
    expect(subagentChipWords({ total: 0, refused: 0, notStarted: 1, rejected: 1, waiting: 1 })).toBe("You rejected the spawn · 1 waiting for you");
    expect(subagentChipTitle({ total: 0, refused: 0, notStarted: 2, rejected: 2 }, [], ["too risky"])).toBe("Show the spawns you rejected (Alt+S). Rejected by you: too risky");
  });

  it("TR10-CHIP-REJECTED-BESIDE renders 2 subagents · 1 rejected by you", async () => {
    held.subagents = [session("s_1"), session("s_2")];
    held.nodes = [toolCall("call_1", REJECTED), wait("int_call_1")];
    expect((await chip()).textContent).toBe("2 subagents · 1 rejected by you");
  });

  it("TR10-CHIP-REFUSED-KEEPS keeps 1 subagent not started for a call with no approval hook", async () => {
    held.nodes = [toolCall("call_2", "no approval hook")];
    const button = await chip();
    expect(button.textContent).toBe("1 subagent not started");
    expect(button.title).toBe("Show why this turn's subagents did not start (Alt+S). Not started: no approval hook");
  });
});
