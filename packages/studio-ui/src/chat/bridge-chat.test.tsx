// A LangGraph bridge entry whose run holds `messages` offers a read-only Chat view beside its graph; one without does not.
// Rendered under SSR with the run read and the graph screen stubbed: what is offered, and what the transcript shows.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioProjectState, StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_ENTRY_SCREENS, type LazyEntryScreen } from "../app/registry.js";
import type { GraphRoute } from "../router/routes.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { BridgeChatScreen, runBefore } from "./BridgeChatScreen.js";

const held = vi.hoisted(() => ({
  entryRoutes: [] as unknown[],
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  run: undefined as unknown,
  /** What each read answers, where a test needs more than one run. */
  byKey: undefined as undefined | ((key: string) => unknown),
  keys: [] as string[]
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    held.keys.push(key);
    const value = held.byKey === undefined ? held.run : held.byKey(key);
    return value === undefined ? { state: "loading" } : { state: "ready", value };
  }
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...await original<typeof import("../changes/ProjectProvider.js")>(),
  useProject: () => ({ project: held.project, version: 0, live: true })
}));
vi.mock("../app/EntryView.js", async (original) => ({
  ...await original<typeof import("../app/EntryView.js")>(),
  EntryView: (props: { readonly route: unknown }) => { held.entryRoutes.push(props.route); return <div data-testid="entry-view-stub" />; }
}));

const runView = (output: unknown): StudioRunView => ({
  id: "run_1", workflowId: "bridge", traceId: "t", status: "waiting", createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
  output: output as StudioRunView["output"], supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "graph"
});

const transcript = {
  messages: [
    { type: "system", content: "You help with refunds." },
    { type: "human", content: "Refund order 7" },
    { type: "ai", content: "Looking it up.", tool_calls: [{ name: "lookup", args: { order: 7 }, id: "call_1" }] },
    { type: "tool", content: "order 7: 20 EUR", tool_call_id: "call_1", name: "lookup" },
    { type: "ai", content: "", tool_calls: [{ name: "refund", args: { order: 7 }, id: "call_2" }] }
  ]
};

function render(route: Partial<GraphRoute> = {}): string {
  const full = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0, ...route } as GraphRoute;
  return renderToStaticMarkup(<BridgeChatScreen entryId="graph" route={full} navigate={() => undefined} theme="light" onThreadChange={() => undefined} />);
}

beforeEach(() => {
  held.project = { runs: {}, threads: {}, interrupts: {} };
  held.run = undefined;
  held.byKey = undefined;
  held.keys = [];
  held.entryRoutes = [];
});

describe("a LangGraph bridge entry's chat transcript", () => {
  it("is the bridge kind's screen, loaded when a bridge entry first opens", async () => {
    const screen = STUDIO_ENTRY_SCREENS.find((item) => item.kind === "bridge")?.Screen as LazyEntryScreen | undefined;
    expect(screen).not.toBe(BridgeChatScreen);
    expect(await screen?.load()).toBe(BridgeChatScreen);
  });

  it("offers Chat beside the graph when the run's values hold messages", () => {
    held.run = runView(transcript);
    const html = render();
    expect(html).toContain('data-testid="entry-view-stub"');
    expect(html).toContain('data-testid="mode-toggle"');
    expect(html).toContain('data-mode="graph"');
    expect(html).not.toContain('data-testid="bridge-chat"');
  });

  it("does not offer Chat for a run without messages, while the run loads, or with no run", () => {
    held.run = runView({ answer: 4 });
    expect(render()).not.toContain("mode-toggle");
    held.run = undefined;
    expect(render()).not.toContain("mode-toggle");
    held.run = runView(transcript);
    expect(render({ kind: "entry", entryId: "graph", runId: undefined } as Partial<GraphRoute>)).not.toContain("mode-toggle");
  });

  it("renders the transcript read-only in Chat: messages, paired and pending tool calls, no composer", () => {
    held.run = runView(transcript);
    const html = render({ view: "transcript" });
    expect(html).toContain('data-testid="bridge-chat"');
    expect(html).not.toContain('data-testid="entry-view-stub"');
    expect(html).toContain('data-mode="chat"');
    expect(html).toContain("You help with refunds.");
    expect(html).toContain("Refund order 7");
    expect(html).toContain("Looking it up.");
    expect(html).toMatch(/data-call-id="call_1"[^>]*data-tool="lookup"/);
    expect(html).toContain("order 7: 20 EUR");
    expect(html).toMatch(/data-call-id="call_2"[^>]*data-tool="refund"/);
    expect(html).toContain("Pending");
    expect(html).not.toContain("Failed");
    expect(html).not.toMatch(/<textarea|<form|data-testid="chat-(retry|edit)"|disabled/);
  });

  it("follows the thread's newest run when the route names none", () => {
    held.project = { runs: {}, threads: { thread_1: { lastRunId: "run_9" } }, interrupts: {} } as unknown as StudioProjectState;
    held.run = runView(transcript);
    render({ runId: undefined });
    expect(held.keys.some((key) => key.includes("run_9"))).toBe(true);
  });

  it("falls back to the graph when Chat is asked for but the run has no messages, without handing the graph the Chat mode", () => {
    held.run = runView({ answer: 4 });
    const html = render({ view: "transcript" });
    expect(html).toContain('data-testid="entry-view-stub"');
    expect(html).not.toContain("bridge-chat");
    // The graph starts runs with the route it was given: a later run must not jump to Chat unasked.
    expect(held.entryRoutes.at(-1)).not.toHaveProperty("view", "transcript");
  });

  it("keeps the last transcript in Chat while the thread's newer run is read, rather than mounting the graph", () => {
    held.project = { runs: {}, threads: { thread_1: { lastRunId: "run_2" } }, interrupts: {} } as unknown as StudioProjectState;
    held.run = runView(transcript);
    const html = render({ runId: undefined, view: "transcript" });
    expect(html).toContain('data-testid="bridge-chat"');
    expect(html).not.toContain('data-testid="entry-view-stub"');
    expect(html).toContain("Refund order 7");
    expect(html).toContain('data-testid="bridge-chat-newer"');
  });

  it("does not offer Chat for a waiting run whose only messages are its turn's input", () => {
    held.run = { ...runView({ waiting: { kind: "interrupt" } }), checkpoints: [{ id: "cp", phase: "waiting", superstep: 0, createdAt: "",
      completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"], state: { input: { messages: [{ role: "user", content: "book it" }] } } }] };
    expect(render()).not.toContain("mode-toggle");
  });
});

describe("the chat while the newest run has no messages of its own", () => {
  const input = (text: string) => [{ id: "cp", phase: "running", superstep: 0, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"], state: { input: { messages: [{ role: "user", content: text }] } } }];
  const answered = (text: string) => ({ ...runView({ messages: [{ type: "human", content: "Refund order 7" }, { type: "ai", content: text }] }), id: "run_1", status: "succeeded" });
  const summary = (id: string, status: string, updatedAt: string, threadId = "thread_1") => ({ id, status, updatedAt, threadId, entryId: "graph", toolCallWaiting: false, attempt: 1, lastCheckpointId: null });
  const second = (status: string, output: unknown = null) => ({ ...runView(output), id: "run_2", status, createdAt: "2026-01-01T00:00:01Z", checkpoints: input("And order 8?") });
  /** Two turns: the first answered, the second as given. The page reads both by their ids. */
  const two = (status: string, output?: unknown) => {
    held.project = { runs: { run_1: summary("run_1", "succeeded", "2026-01-01T00:00:01Z"), run_2: summary("run_2", status, "2026-01-01T00:00:02Z"), other: summary("other", "succeeded", "2026-01-01T00:00:03Z", "thread_2") },
      threads: { thread_1: { lastRunId: "run_2" } }, interrupts: {} } as unknown as StudioProjectState;
    held.run = undefined;
    held.byKey = (key) => key.startsWith("bridge-chat-run:run_2") ? second(status, output) : key === "bridge-chat-before:run_1" ? answered("Done: 20 EUR.") : undefined;
  };
  const show = (route: Partial<GraphRoute> = {}) => render({ runId: "run_2", view: "transcript", ...route });

  it.each([["running", null, "Working on it…"], ["queued", null, "Working on it…"], ["waiting", { waiting: { kind: "interrupt" } }, "The agent waits for your answer."],
    ["failed", { error: "Adapter execution failed: KeyError: 'C-999'" }, "This message got no answer: Adapter execution failed: KeyError: &#x27;C-999&#x27;"], ["cancelled", null, "Stopped before it answered."]])(
    "%s: the turn before, what was asked and how it stands", (status, output, words) => {
      two(status, output);
      const html = show();
      expect(html).toContain('data-testid="bridge-chat"');
      expect(html).not.toContain('data-testid="entry-view-stub"');
      const at = ["Refund order 7", "Done: 20 EUR.", "And order 8?", words].map((text) => html.indexOf(text));
      expect(at.every((place) => place >= 0), JSON.stringify(at)).toBe(true);
      expect([...at].sort((left, right) => left - right)).toEqual(at);
      expect(html).toContain("The messages of this chat");
      expect(html.includes('data-testid="bridge-chat-turn-graph"')).toBe(status === "waiting" || status === "failed");
    });

  it("offers Chat in the graph after a failed run, so there is a way back, and none for a thread without messages", () => {
    two("failed", { error: "no" });
    expect(show({ view: undefined })).toContain('data-testid="mode-toggle"');
    held.project = { ...held.project, runs: { run_2: held.project.runs.run_2! } };
    expect(show({ view: undefined })).not.toContain("mode-toggle");
  });

  it("shows the first message of a chat with how it stands, and an answered run its own messages alone", () => {
    two("running");
    held.project = { ...held.project, runs: { run_2: held.project.runs.run_2! } };
    const first = show();
    expect(first).toContain("And order 8?");
    expect(first).toContain("Working on it…");
    two("succeeded");
    held.byKey = (key) => key.startsWith("bridge-chat-run:run_2") ? { ...answered("All refunded."), id: "run_2" } : undefined;
    const html = show();
    expect(html).toContain("All refunded.");
    expect(html).not.toMatch(/bridge-chat-turn|And order 8/);
  });

  it("takes the turn right before the run: not a failed one, not another thread's, not a later one", () => {
    const runs = [summary("b", "succeeded", "2"), summary("a", "succeeded", "1"), summary("c", "failed", "3"), summary("d", "failed", "4"), summary("e", "succeeded", "5"), summary("x", "succeeded", "3", "thread_2")];
    const project = { runs: Object.fromEntries(runs.map((run) => [run.id, run])), threads: {}, interrupts: {} } as unknown as StudioProjectState;
    expect([["d", "3"], ["e", "4"], ["a", "0"], ["b", "1"], ["unknown", "9"]].map(([id, createdAt]) => runBefore(project, "thread_1", { id: id!, createdAt: createdAt! }))).toEqual(["b", "b", undefined, "a", "e"]);
  });
});

describe("the chat view's route", () => {
  it("round-trips view=transcript and keeps view=graph (view=chat stays an agent's default, no view)", () => {
    const chat = parseRoute("#/t/thread_1?run=run_1&view=transcript");
    expect(chat).toMatchObject({ kind: "thread", threadId: "thread_1", runId: "run_1", view: "transcript" });
    expect(routeHash(chat)).toContain("view=transcript");
    expect(parseRoute("#/t/thread_1?view=graph")).toMatchObject({ view: "graph" });
    expect(parseRoute("#/t/thread_1?view=chat")).not.toHaveProperty("view");
    expect(parseRoute("#/t/thread_1?view=other")).not.toHaveProperty("view");
  });
});
