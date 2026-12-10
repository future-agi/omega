// A LangGraph MessagesState entry's Chat view takes a message: the Composer shows when, and only when, the entry takes a
// send (the server's own signal: bridge kind, framework "langgraph", an input schema with an own `messages` array). A run
// answering turns Send into Stop; a refusal is said in plain words; the paused case points at the pause.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioEntry, type StudioEntrySchemas, type StudioProjectState, type StudioRunView } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";
import { answeringRunOf, pausedRunOf, pausedRunOfRefusal, pauseRoute, sendRefusal, takesSend } from "./bridge-send.js";

const held = vi.hoisted(() => ({
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  run: undefined as unknown,
  entry: undefined as unknown,
  schemas: undefined as unknown
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    const value = key.startsWith("bridge-chat-entry:") ? held.entry : key.startsWith("bridge-chat-schemas:") ? held.schemas : held.run;
    return value === undefined ? { state: "loading" } : { state: "ready", value };
  }
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...await original<typeof import("../changes/ProjectProvider.js")>(),
  useProject: () => ({ project: held.project, version: 0, live: true })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { call: () => Promise.reject(new Error("not in SSR")) } })
}));
vi.mock("../app/EntryView.js", async (original) => ({
  ...await original<typeof import("../app/EntryView.js")>(),
  EntryView: () => <div data-testid="entry-view-stub" />
}));

const entry = (over: Record<string, unknown> = {}) => ({ id: "graph", kind: "bridge", framework: "langgraph", label: "Graph", runnable: true, ...over }) as unknown as StudioEntry;
const schemas = (properties: unknown) => ({ protocol: "studio-schemas/1", entryId: "graph", output: null, state: null, tools: [],
  input: properties === undefined ? null : { source: "manifest", schema: { type: "object", properties } } }) as unknown as StudioEntrySchemas;
const messagesSchemas = schemas({ messages: { type: "array" } });

const runView = (): StudioRunView => ({
  id: "run_1", workflowId: "bridge", traceId: "t", status: "succeeded", createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
  output: { messages: [{ type: "human", content: "hi" }, { type: "ai", content: "hello" }] } as StudioRunView["output"],
  supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "graph"
});

function project(status: string | undefined): StudioProjectState {
  return { runs: status === undefined ? {} : { run_1: { status, attempt: 1 } }, threads: { thread_1: { lastRunId: "run_1" } }, interrupts: {} } as unknown as StudioProjectState;
}

function render(route: Partial<GraphRoute> = {}): string {
  const full = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0, view: "transcript", ...route } as GraphRoute;
  return renderToStaticMarkup(<BridgeChatScreen entryId="graph" route={full} navigate={() => undefined} theme="light" onThreadChange={() => undefined} />);
}

beforeEach(() => {
  held.project = project("succeeded");
  held.run = runView();
  held.entry = entry();
  held.schemas = messagesSchemas;
});

describe("which entries take a send", () => {
  it("takes one for a LangGraph bridge entry whose input has a messages array", () => {
    expect(takesSend(entry(), messagesSchemas)).toBe(true);
    expect(takesSend(entry(), schemas({ messages: {} }))).toBe(true);
  });
  it("does not for another framework or kind, a missing schema, or no messages property", () => {
    expect(takesSend(entry({ framework: "crewai" }), messagesSchemas)).toBe(false);
    expect(takesSend(entry({ framework: undefined }), messagesSchemas)).toBe(false);
    expect(takesSend(entry({ kind: "agent" }), messagesSchemas)).toBe(false);
    expect(takesSend(entry(), schemas(undefined))).toBe(false);
    expect(takesSend(entry(), schemas({ question: { type: "string" } }))).toBe(false);
    expect(takesSend(entry(), schemas({ messages: { type: "string" } }))).toBe(false);
    expect(takesSend(undefined, messagesSchemas)).toBe(false);
    expect(takesSend(entry(), undefined)).toBe(false);
  });
  it("reads own fields only", () => {
    const inherited = Object.create({ framework: "langgraph" }) as Record<string, unknown>;
    Object.assign(inherited, { id: "graph", kind: "bridge" });
    expect(takesSend(inherited as never, messagesSchemas)).toBe(false);
    const proto = Object.create({ messages: { type: "array" } }) as Record<string, unknown>;
    expect(takesSend(entry(), { ...messagesSchemas, input: { source: "manifest", schema: { properties: proto } } } as never)).toBe(false);
  });
});

describe("the run a message waits for, and the pause that refuses it", () => {
  it("is answering while the thread's newest run runs or is queued, and its id is what Stop cancels", () => {
    expect(answeringRunOf(project("running"), "thread_1")).toBe("run_1");
    expect(answeringRunOf(project("queued"), "thread_1")).toBe("run_1");
    expect(answeringRunOf(project("succeeded"), "thread_1")).toBeUndefined();
    expect(answeringRunOf(project("waiting"), "thread_1")).toBeUndefined();
    expect(answeringRunOf(project(undefined), "thread_1")).toBeUndefined();
    expect(answeringRunOf(project("running"), "other")).toBeUndefined();
  });
  it("is paused while the newest run waits at an interrupt or a breakpoint", () => {
    expect(pausedRunOf(project("waiting"), "thread_1")).toBe("run_1");
    expect(pausedRunOf(project("paused"), "thread_1")).toBe("run_1");
    expect(pausedRunOf(project("succeeded"), "thread_1")).toBeUndefined();
  });
});

describe("lens repairs: the server's own gate and refusals", () => {
  it("takes no send for an entry that cannot run here, as the server refuses it", () => {
    expect(takesSend(entry({ runnable: false }), messagesSchemas)).toBe(false);
    const { runnable: _runnable, ...absent } = entry() as unknown as Record<string, unknown>;
    expect(takesSend(absent as unknown as StudioEntry, messagesSchemas)).toBe(false);
    expect(takesSend(entry(), messagesSchemas)).toBe(true);
  });
  it("names the paused run from the server's refusal, not from what the page last saw", () => {
    const paused = new StudioClientError(409, "thread_busy", "Answer or continue the graph's pending pause", { threadId: "thread_1", runId: "run_3" });
    expect(pausedRunOfRefusal(paused, undefined)).toBe("run_3");
    expect(pausedRunOfRefusal(paused, "run_1")).toBe("run_3");
    const answering = new StudioClientError(409, "thread_busy", "Wait for the answer or stop it", { threadId: "thread_1" });
    expect(pausedRunOfRefusal(answering, "run_1")).toBeUndefined();
    expect(pausedRunOfRefusal(new StudioClientError(409, "thread_busy", "busy"), "run_1")).toBe("run_1");
    expect(pausedRunOfRefusal(new StudioClientError(409, "invalid_run", "no", { runId: "run_3" }), "run_1")).toBeUndefined();
    expect(pausedRunOfRefusal(new Error("offline"), "run_1")).toBeUndefined();
  });
  it("opens the paused run itself in the graph, whatever run the Chat view shows", () => {
    expect(pauseRoute("thread_1", "run_3")).toEqual({ kind: "thread", threadId: "thread_1", runId: "run_3", xray: 0 });
  });
});

describe("a refused send, in words", () => {
  const busy = new StudioClientError(409, "thread_busy", "Answer or continue the graph's pending pause before sending another message");
  it("says to answer or continue the pause first when it is paused", () => {
    expect(sendRefusal(busy, true)).toMatch(/answer or continue the pause first/i);
  });
  it("says to wait for the answer or stop it when a run is answering", () => {
    expect(sendRefusal(new StudioClientError(409, "thread_busy", "Wait for the answer or stop it"), false)).toBe("Wait for the answer or stop it");
  });
  it("shows the server's message for any other refusal", () => {
    expect(sendRefusal(new StudioClientError(409, "invalid_run", "no"), false)).toBe("no");
    expect(sendRefusal(new Error("offline"), false)).toBe("offline");
  });
});

describe("the Chat view's message box", () => {
  it("shows the Composer when the entry takes a send", () => {
    const html = render();
    expect(html).toContain('data-testid="chat-composer"');
    expect(html).toContain('data-testid="chat-send"');
    expect(html).toContain("hello");
    expect(html).not.toContain("disabled");
  });
  it("shows no Composer while the entry or its schemas are not read, or when the entry takes no send", () => {
    held.entry = undefined;
    expect(render()).not.toContain("chat-composer");
    held.entry = entry();
    held.schemas = undefined;
    expect(render()).not.toContain("chat-composer");
    held.schemas = schemas({ question: { type: "string" } });
    expect(render()).not.toContain("chat-composer");
    held.schemas = messagesSchemas;
    held.entry = entry({ framework: "crewai" });
    expect(render()).not.toContain("chat-composer");
  });
  it("shows no Composer from another entry's reads that have not been replaced yet", () => {
    held.entry = entry({ id: "earlier" });
    expect(render()).not.toContain("chat-composer");
    held.entry = entry();
    held.schemas = { ...messagesSchemas, entryId: "earlier" };
    expect(render()).not.toContain("chat-composer");
  });
  it("shows no Composer in the graph view", () => {
    expect(render({ view: undefined })).not.toContain("chat-composer");
  });
  it("makes Send into Stop while the thread's run answers", () => {
    held.project = project("running");
    const html = render();
    expect(html).toContain('data-testid="chat-stop"');
    expect(html).not.toContain('data-testid="chat-send"');
  });
});
