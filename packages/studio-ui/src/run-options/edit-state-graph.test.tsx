// Edit state for a LangGraph graph: its own state is what is edited, not the output of the one step ("agent") that Studio records
// around it. Only the fields that were changed are sent, with the graph's own step it goes on after; a refusal is said and what was
// typed stays, although the refused attempt is a run on the conversation for a moment. Browser leaves mocked as in
// edit-state-refused.test.tsx; e2e/langgraph-edit-state.spec.ts has the real graph.
import {
  type StudioCheckpoint,
  StudioClient,
  type StudioEntry,
  type StudioGraphDocument,
  type StudioRunView,
} from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { type RunModel, runFromView } from "../run/run-model.js";
import { EditStateDrawer, graphStepChoices, NO_GRAPH_STATE } from "./EditStateDrawer.js";
import { graphSides, graphStateNames } from "./state-edit-words.js";

const h = vi.hoisted(() => ({
  status: "paused",
  takes: true,
  state: {} as object,
  navigate: vi.fn(),
  close: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}));
vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({
    project: { threads: { claims: { lastRunId: "run-1", lastRunStatus: h.status } } },
  }),
}));
vi.mock("../app/hooks.js", async (original) => {
  const actual = await original<typeof import("../app/hooks.js")>();
  return {
    ...actual,
    useMediaQuery: () => false,
    useLoad: (key: string) => ({
      state: "ready",
      value: key.startsWith("graph-state:") ? h.state : entry(),
    }),
  };
});

const api = new StudioClient({
  baseUrl: "http://studio.test",
  token: "fixture-only",
  fetch: (input, init) => h.fetch(input, init),
});
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  info: undefined,
};
const entry = (): StudioEntry => ({
  id: "claims",
  label: "Claims",
  kind: "bridge",
  source: { module: "./claims.py", export: "claims" },
  status: "ready",
  loadError: null,
  runnable: true,
  default: true,
  fingerprint: "sha256:fixture",
  ...(h.takes ? { bridgeStateEditContinue: true as const } : {}),
});
const graph = {
  nodes: [
    { id: "intake", label: "Intake" },
    { id: "review", label: "Review" },
    { id: "write_decision", label: "Write decision" },
  ],
} as unknown as StudioGraphDocument;
const saved = (id: string, next: readonly string[]): StudioCheckpoint => ({
  id,
  superstep: 0,
  phase: "after_superstep",
  createdAt: "2026-11-16T00:00:00Z",
  completedNodeIds: [],
  scheduledNodeIds: [],
  nextNodeIds: [...next],
  matchedEdgeIds: [],
  // As the server records it: the input and where the graph's own process keeps the rest.
  state: {
    input: { claim: "C-307" },
    bridge: {
      entryId: "claims",
      sdkCheckpoint: { threadId: "claims", checkpointNs: "", checkpointId: `native-${id}` },
    },
  } as unknown as StudioCheckpoint["state"],
});
const VALUES = { claim: "C-307", payout: 4700, notes: ["seen"] };
const view = (afterIntake: readonly string[] = ["review"]): StudioRunView => ({
  id: "run-1",
  workflowId: "claims",
  traceId: "trace",
  entryId: "claims",
  threadId: "claims",
  status: "paused",
  createdAt: "2026-11-16T00:00:00Z",
  updatedAt: "2026-11-16T00:00:01Z",
  startedAt: "2026-11-16T00:00:00Z",
  endedAt: null,
  output: null,
  supersteps: 1,
  checkpoints: [
    saved("cp-1", ["intake"]),
    saved("cp-2", afterIntake),
    saved("cp-3", ["write_decision"]),
  ],
  steps: [],
});

let host: ActionHost | undefined;
let selected: RunModel;
const mount = () => {
  host = new ActionHost(() => (
    <EditStateDrawer
      close={h.close}
      entryId="claims"
      runId="run-1"
      run={selected}
      threadId="claims"
      focus={undefined}
      graph={graph}
    />
  ));
  return host;
};
const html = () => renderToStaticMarkup(host!.tree);
const sent = () => JSON.parse(String(h.fetch.mock.calls[0]![1]!.body)) as Record<string, unknown>;
beforeEach(() => {
  vi.clearAllMocks();
  h.status = "paused";
  h.takes = true;
  h.state = { native: { values: VALUES } };
  selected = runFromView(view());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", {
    location: new URL("http://studio.test/#/e/claims?run=run-1"),
    innerHeight: 900,
  });
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
});

it("shows the graph's own state, and goes on after the step that wrote it", () => {
  mount();
  for (const field of ["claim", "payout", "notes"])
    expect(controls(host!.tree, `state-field-${field}`), field).toHaveLength(1);
  expect(html()).toContain("Go on after");
  expect((controls(host!.tree, "edit-state-node")[0]!.props as { value: string }).value).toBe(
    "review",
  );
});

it("sends only what was changed", async () => {
  h.fetch.mockResolvedValue(
    Response.json({ error: { code: "invalid_request", message: "no" } }, { status: 422 }),
  );
  mount();
  change(host!, "state-field-payout", "5000");
  click(host!, "edit-state-save");
  await host!.settle();
  expect(new URL(String(h.fetch.mock.calls[0]![0])).pathname).toBe("/studio/v1/runs/run-1/fork");
  expect(sent()).toEqual({
    checkpointId: "cp-3",
    asNode: "review",
    patch: { state: [{ channel: "payout", update: 5000 }] },
  });
});

it("sends nothing while nothing was changed", async () => {
  mount();
  click(host!, "edit-state-save");
  await host!.settle();
  expect(h.fetch).not.toHaveBeenCalled();
  expect(html()).toContain("Change a value first");
});

it("says a refusal and keeps what was typed, although the attempt ran on the conversation", async () => {
  h.fetch.mockImplementation(async () => {
    h.status = "running";
    host!.render();
    return Response.json(
      { error: { code: "invalid_request", message: "Invalid LangGraph state update" } },
      { status: 422 },
    );
  });
  mount();
  change(host!, "state-field-payout", "5000");
  click(host!, "edit-state-save");
  await host!.settle();
  expect(html()).toContain("Could not fork from here: Invalid LangGraph state update");
  expect((controls(host!.tree, "state-field-payout")[0]!.props as { value: string }).value).toBe(
    "5000",
  );
});

it("lets the person choose where it goes on when several steps wrote at once", () => {
  const several = view(["review", "intake"]);
  expect(graphStepChoices(several, several.checkpoints[2], graph)[0]).toBe("");
  selected = runFromView(several);
  mount();
  expect(
    (controls(host!.tree, "edit-state-save")[0]!.props as { disabled: boolean }).disabled,
  ).toBe(true);
  expect(html()).toContain("Choose a step");
});

it("says so where the process takes no changed state", () => {
  h.takes = false;
  mount();
  expect(html()).toContain(renderToStaticMarkup(<>{NO_GRAPH_STATE}</>));
});

it("says so when the state cannot be read, and offers nothing to send", () => {
  h.state = {};
  mount();
  expect(html()).toContain("could not be read");
  expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
});

it("shows what was replaced, and nothing it cannot know of a list the graph may add to", () => {
  expect(graphSides(VALUES, { payout: 5000, notes: ["checked by hand"], letter: "Dear" })).toEqual({
    before: { payout: 4700 },
    after: { payout: 5000, letter: "Dear" },
  });
});

it("knows the names of the graph's state only where its process describes them", () => {
  const schema = { type: "object", properties: { claim: {}, payout: {} } };
  expect(graphStateNames({ state: { source: "langgraph", schema } } as never)).toEqual([
    "claim",
    "payout",
  ]);
  expect(graphStateNames({ state: null } as never)).toBeUndefined();
  expect(graphStateNames({ state: { source: "langgraph", schema: {} } } as never)).toBeUndefined();
});
