// @vitest-environment jsdom
// The Subagents panel, round 3: a run whose spawn tool calls were not allowed (an approval rejected them) says so and
// why, instead of "This run started no subagents"; a failed subagent says its exit code (or the code its trace
// records) beside "Failed", and not its stderr; and Copy link copies the thread's route when the panel is on a thread.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";
import { SubagentsBody, type LoadedSubagents } from "./SubagentsView.js";
import { subagentSpawnCallsNotAllowed, subagentStatusWords } from "./subagent-rows.js";

const at = (ms: number) => new Date(Date.parse("2026-11-22T10:00:00.000Z") + ms).toISOString();
const NO_HANDLER = "Tool approval is required, but no approval handler is configured.";

function node(fields: Partial<StudioSubagent> & Pick<StudioSubagent, "id" | "status">): StudioSubagent {
  return {
    sessionId: fields.id, parentSessionId: null, task: null, profileName: null, runtime: "shell", startedAt: at(0), endedAt: at(1), durationMs: 1,
    exitCode: 0, code: null, message: null, childRunId: null, children: [], outputPreview: null, outputRecorded: false, startedByTool: false, ...fields
  };
}

function toolNode(callId: string, toolName: string, status: "not-run" | "succeeded" | "failed", error: string | null): StudioTraceNode {
  return {
    kind: "tool", id: `tool:${callId}`, parentId: "step:lead:1", nodeId: "lead", occurrence: 1, status, startedAt: null, endedAt: null, offsetMs: null, durationMs: null,
    call: { callId, toolName, source: "model", tag: null, status, startedAt: null, durationMs: null, progress: [], error, arguments: null }
  };
}

const rejected = (callId: string) => toolNode(callId, "subagent_session_start", "not-run", JSON.stringify({ approval: "rejected", reason: NO_HANDLER }));

describe("spawn calls that were not allowed", () => {
  it("counts the spawn tools' calls that did not run, with their reasons once each", () => {
    const nodes = [rejected("c1"), rejected("c2"), toolNode("c3", "subagent_spawn", "not-run", "Only the reviewer profile may run."),
      toolNode("c4", "lookup", "not-run", "Nope."), toolNode("c5", "subagent_session_start", "succeeded", null)];
    expect(subagentSpawnCallsNotAllowed(nodes)).toEqual({ count: 3, reasons: [NO_HANDLER, "Only the reviewer profile may run."] });
    expect(subagentSpawnCallsNotAllowed([])).toEqual({ count: 0, reasons: [] });
  });

  it("the empty panel says how many spawn calls were not allowed, and why", () => {
    const loaded: LoadedSubagents = { state: "ready", subagents: [], notAllowed: subagentSpawnCallsNotAllowed([rejected("c1"), rejected("c2"), rejected("c3")]) };
    const html = renderToStaticMarkup(<SubagentsBody loaded={loaded} entryId="lead" />);
    expect(html).toContain(`No subagent started. 3 spawn calls were not allowed: ${NO_HANDLER}`);
    expect(html).not.toContain("This run started no subagents.");
    const one = renderToStaticMarkup(<SubagentsBody loaded={{ state: "ready", subagents: [], notAllowed: subagentSpawnCallsNotAllowed([rejected("c1")]) }} entryId="lead" />);
    expect(one).toContain(`No subagent started. 1 spawn call was not allowed: ${NO_HANDLER}`);
  });

  it("with no refused spawn call, the empty panel reads as before", () => {
    const html = renderToStaticMarkup(<SubagentsBody loaded={{ state: "ready", subagents: [], notAllowed: { count: 0, reasons: [] } }} entryId="lead" />);
    expect(html).toContain("This run started no subagents.");
    expect(html).not.toContain("No subagent started.");
  });
});

describe("a failed subagent's reason", () => {
  it("says the exit code, or the code the trace records, beside Failed", () => {
    expect(subagentStatusWords(node({ id: "a", status: "failed", exitCode: 1 }))).toBe("Failed: exit code 1");
    expect(subagentStatusWords(node({ id: "b", status: "failed", exitCode: 1, code: "spawn_enoent" }))).toBe("Failed: spawn_enoent");
    expect(subagentStatusWords(node({ id: "c", status: "failed", exitCode: null }))).toBe("Failed");
    expect(subagentStatusWords(node({ id: "d", status: "finished", exitCode: 0 }))).toBe("Finished");
    expect(subagentStatusWords(node({ id: "e", status: "cancelled", exitCode: 1 }))).toBe("Stopped");
    expect(subagentStatusWords(node({ id: "f", status: "cancelled", exitCode: 1, code: "turn_ended" }))).toBe("Stopped because the turn ended");
  });

  it("the row and its detail show it, and the detail does not call the code a refusal", async () => {
    const failed = node({ id: "s_f", status: "failed", exitCode: 1, profileName: "Code reviewer", task: "Review diff A", startedByTool: true });
    const html = renderToStaticMarkup(<SubagentsBody loaded={{ state: "ready", subagents: [failed] }} entryId="lead" />);
    expect(html).toContain("Failed: exit code 1");
    const coded = node({ id: "s_c", status: "failed", exitCode: 1, code: "spawn_enoent" });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => { root.render(<SubagentsBody loaded={{ state: "ready", subagents: [coded] }} entryId="lead" runId="run_1" focus="s_c" />); });
    const detail = host.querySelector('[data-testid="subagent-detail"]')!.textContent ?? "";
    expect(detail).toContain("Failed: spawn_enoent");
    expect(detail).toContain("Failure code");
    expect(detail).not.toContain("Refusal code");
    await act(async () => { root.unmount(); });
    host.remove();
  });
});

describe("Copy link", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  afterEach(async () => {
    if (root !== undefined) await act(async () => { root!.unmount(); });
    host?.remove(); root = undefined; host = undefined;
    vi.unstubAllGlobals();
  });

  async function copied(props: { readonly threadId?: string }): Promise<string> {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const finished = node({ id: "s_1", status: "finished" });
    await act(async () => { root!.render(<SubagentsBody loaded={{ state: "ready", subagents: [finished] }} entryId="lead" runId="run_7" focus="s_1" {...props} />); });
    await act(async () => { host!.querySelector<HTMLButtonElement>(".subagent-copy-link")!.click(); });
    return writeText.mock.calls[0]![0];
  }

  it("copies the thread route with the subagent on a thread", async () => {
    expect(await copied({ threadId: "thread_1" })).toMatch(/#\/t\/thread_1\?run=run_7&subagent=s_1$/);
  });

  it("copies the entry route when there is no thread", async () => {
    expect(await copied({})).toMatch(/#\/e\/lead\?run=run_7&subagent=s_1$/);
  });
});
