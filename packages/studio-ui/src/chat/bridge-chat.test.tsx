// A LangGraph bridge entry whose run holds `messages` offers a read-only Chat view beside its graph; one without does not.
// Rendered under SSR with the run read and the graph screen stubbed: what is offered, and what the transcript shows.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioProjectState, StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_ENTRY_SCREENS, type LazyEntryScreen } from "../app/registry.js";
import type { GraphRoute } from "../router/routes.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";

const held = vi.hoisted(() => ({
  entryRoutes: [] as unknown[],
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  run: undefined as unknown,
  keys: [] as string[]
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    held.keys.push(key);
    return held.run === undefined ? { state: "loading" } : { state: "ready", value: held.run };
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
