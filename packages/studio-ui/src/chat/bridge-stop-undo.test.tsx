// A LangGraph MessagesState entry's Chat view takes a message: the Composer shows when, and only when, the entry takes a
// send (the server's own signal: bridge kind, framework "langgraph", an input schema with an own `messages` array). A run
// answering turns Send into Stop; a refusal is said in plain words; the paused case points at the pause.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { type StudioEntry, type StudioEntrySchemas, type StudioProjectState, type StudioRunView } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";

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

function project(status: string | undefined, attempt = 1): StudioProjectState {
  return { runs: status === undefined ? {} : { run_1: { status, attempt } }, threads: { thread_1: { lastRunId: "run_1" } }, interrupts: {} } as unknown as StudioProjectState;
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


it("Chat offers Stop and undo while a native LangGraph thread run answers, never for a saved-state entry or a resumed run", () => {
  held.entry = entry({ state: "native" });
  held.project = project("running");
  const html = render();
  expect(html).toContain('data-testid="chat-stop-undo"');
  expect(html).toContain('data-testid="chat-stop"');
  held.entry = entry({ state: "save" });
  expect(render()).not.toContain("chat-stop-undo");
  held.entry = entry({ state: "native" });
  held.project = project("running", 2);
  expect(render()).not.toContain("chat-stop-undo");
  held.project = project("succeeded");
  expect(render()).not.toContain("chat-stop-undo");
});
