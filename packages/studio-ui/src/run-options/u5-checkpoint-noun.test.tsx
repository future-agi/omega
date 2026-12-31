// One noun for one concept: Edit state says "checkpoint" (the docs' noun) when the run has none to edit or none of its steps
// finished at it, not "saved point". Real callbacks; browser leaves mocked as in edit-state-refused.test.tsx. Not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCaller, type StudioCheckpoint, type StudioEntry, type StudioInfo, type StudioRunView } from "@omega/studio-protocol/client";
import { EditStateDrawer } from "./EditStateDrawer.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { runFromView, type RunModel } from "../run/run-model.js";

const h = vi.hoisted(() => ({ caller: undefined as StudioCaller | undefined, navigate: vi.fn(), close: vi.fn(), fetch: vi.fn<typeof fetch>(), kind: "workflow" as StudioEntry["kind"] }));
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
  return { ...actual, useMediaQuery: () => false, useLoad: () => ({ state: "ready", value: { ...entry, kind: h.kind, ...(h.kind === "bridge" ? { bridgeStateEditContinue: true } : {}) } }) };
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
const view = (point: StudioCheckpoint): StudioRunView => ({
  id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread/one", status: "paused",
  createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null,
  output: null, supersteps: 2, checkpoints: [point],
  steps: [0, 1].map((superstep): StudioRunView["steps"][number] => ({ nodeId: "counter", kind: "tool", status: "succeeded", superstep,
    startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: superstep + 1 } }))
});
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "threads:create", "runs:create"] };

let host: ActionHost | undefined;
const shown = (point: StudioCheckpoint) => {
  const selected: RunModel = runFromView(view(point));
  host = new ActionHost(() => <EditStateDrawer close={h.close} entryId="entry" runId={selected.runId} run={selected} threadId="thread/one" focus={undefined} />);
  return renderToStaticMarkup(host.tree);
};
beforeEach(() => {
  vi.clearAllMocks(); h.caller = ada; h.kind = "workflow";
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-1"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Edit state names the checkpoint it edits", () => {
  it("a run with no checkpoint after a step with a next step says so in the checkpoint noun", () => {
    // A bridge entry edits only a checkpoint mapped to the agent's own root checkpoint; this run has none.
    h.kind = "bridge";
    const html = shown(checkpoint("cp-plain", 1, 2));
    expect(html).toContain("This run has no checkpoint after a step with a next step.");
    expect(html).not.toMatch(/saved point/i);
  });

  it("a checkpoint at which no step finished says so in the checkpoint noun", () => {
    // The run's steps finished at supersteps 0 and 1; this checkpoint is at step 5.
    const html = shown(checkpoint("cp-later", 5, 2));
    expect(html).toContain("No step finished at this checkpoint, so it has no node output to edit.");
    expect(html).not.toMatch(/saved point/i);
  });
});
