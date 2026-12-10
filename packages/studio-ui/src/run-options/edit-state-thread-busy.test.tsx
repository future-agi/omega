// Edit state's Fork from here refused 409 thread_busy (grade B S7): another run on the conversation holds the thread. The
// drawer says it for people, "Another run on this chat is waiting to start" (or "... is running"), with Open run (the
// blocking run, on its conversation) and Stop it (cancels it, then Fork from here can be pressed again); the thread and
// run ids are only on the clipboard behind Copy reference, never on the page ("Could not fork from here: Thread thread_…"
// is gone). Real callbacks and the protocol client's HTTP serialization; browser leaves mocked as in
// edit-state-refused.test.tsx. Deterministic component interactions; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCaller, type StudioCheckpoint, type StudioEntry, type StudioInfo, type StudioRunView } from "@omega/studio-protocol/client";
import { EditStateDrawer } from "./EditStateDrawer.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView, type RunModel } from "../run/run-model.js";

const h = vi.hoisted(() => ({ caller: undefined as StudioCaller | undefined, navigate: vi.fn(), close: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread/one": { lastRunId: "run-1" } } } }) }));
vi.mock("../app/hooks.js", async (original) => {
  const actual = await original<typeof import("../app/hooks.js")>();
  return { ...actual, useMediaQuery: () => false, useLoad: () => ({ state: "ready", value: entry }) };
});
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: (input, init) => h.fetch(input, init) });
const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "fork"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info(): StudioInfo | undefined { return h.caller === undefined ? undefined : info(h.caller); }
};
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};
const checkpoint = (id: string, superstep: number, count: number): StudioCheckpoint => ({
  id, superstep, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"],
  scheduledNodeIds: ["next"], nextNodeIds: ["next"], matchedEdgeIds: [], state: { input: { untouched: true }, nodes: { counter: { count } } }
});
const view = (): StudioRunView => ({
  id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread/one", status: "paused",
  createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null,
  output: null, supersteps: 2, checkpoints: [checkpoint("cp-latest", 1, 2)],
  steps: [0, 1].map((superstep): StudioRunView["steps"][number] => ({ nodeId: "counter", kind: "tool", status: "succeeded", superstep,
    startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: superstep + 1 } }))
});
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "threads:create", "runs:create"] };
const BUSY_MESSAGE = "Thread thread/one has a run executing or waiting to start (workflow_run_9)";
const busyReply = (busy: "waiting" | "running") => new Response(JSON.stringify({ error: { code: "thread_busy", message: BUSY_MESSAGE,
  details: { threadId: "thread/one", runIds: ["workflow_run_9"], busy } } }), { status: 409, headers: { "content-type": "application/json" } });
const cancelled = () => new Response(JSON.stringify({ ...view(), id: "workflow_run_9", status: "cancelled" }), { status: 200, headers: { "content-type": "application/json" } });

let host: ActionHost | undefined;
let selected: RunModel;
const copied = vi.fn<(text: string) => Promise<void>>();
const mount = () => {
  host = new ActionHost(() => <EditStateDrawer close={h.close} entryId="entry" runId={selected.runId} run={selected} threadId="thread/one" focus={undefined} />);
  return host;
};
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => {
  vi.clearAllMocks(); h.caller = ada; selected = runFromView(view());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-1"), innerHeight: 900 });
  copied.mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: copied } });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

async function refusedFork(busy: "waiting" | "running"): Promise<string> {
  h.fetch.mockResolvedValueOnce(busyReply(busy));
  mount(); click(host!, "edit-state-save"); await host!.settle();
  return html();
}

describe("Fork from here refused because another run holds the conversation", () => {
  it("says another run on this chat is waiting to start, with Open run, Stop it and Copy reference, and no id on the page", async () => {
    const text = await refusedFork("waiting");
    expect(text).toContain("Another run on this chat is waiting to start");
    expect(text).not.toContain("Could not fork from here");
    expect(text).not.toContain("workflow_run_9");
    expect(text).not.toContain("thread/one");
    expect(controls(host!.tree, "thread-busy-open")).toHaveLength(1);
    expect(controls(host!.tree, "thread-busy-stop")).toHaveLength(1);
    expect(controls(host!.tree, "thread-busy-copy")).toHaveLength(1);
    expect(renderToStaticMarkup(<>{controls(host!.tree, "thread-busy-open")}</>)).toContain(">Open run<");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "thread-busy-stop")}</>)).toContain(">Stop it<");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "thread-busy-copy")}</>)).toContain("Copy reference");
  });

  it("says it is running when the blocking run executes", async () => {
    const text = await refusedFork("running");
    expect(text).toContain("Another run on this chat is running");
    expect(text).not.toContain("waiting to start");
  });

  it("Open run opens the blocking run on its conversation", async () => {
    await refusedFork("waiting");
    click(host!, "thread-busy-open"); await host!.settle();
    expect(h.navigate).toHaveBeenCalledWith(expect.objectContaining({ kind: "thread", threadId: "thread/one", runId: "workflow_run_9" }));
  });

  it("Stop it cancels the blocking run, the line goes, and Fork from here can be pressed again", async () => {
    await refusedFork("waiting");
    h.fetch.mockResolvedValueOnce(cancelled());
    click(host!, "thread-busy-stop"); await host!.settle();
    const [url, init] = h.fetch.mock.calls[1]!;
    expect(String(url)).toContain("/studio/v1/runs/workflow_run_9/cancel");
    expect(init?.method).toBe("POST");
    expect(html()).not.toContain("Another run on this chat");
    expect((controls(host!.tree, "edit-state-save")[0]!.props as Record<string, unknown>)["disabled"]).toBeFalsy();
  });

  it("Copy reference puts the conversation and run ids on the clipboard", async () => {
    await refusedFork("waiting");
    click(host!, "thread-busy-copy"); await host!.settle();
    expect(copied).toHaveBeenCalledTimes(1);
    expect(copied.mock.calls[0]![0]).toContain("thread/one");
    expect(copied.mock.calls[0]![0]).toContain("workflow_run_9");
  });
});
