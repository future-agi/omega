// @vitest-environment jsdom
// Asked-run navigation renders the child trace rather than opening a chat transcript.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo } from "@omega/studio-protocol/client";
import { askedRunHref } from "../calls/AskedRunLink.js";
import { parseRoute, type GraphRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../app/EntryView.js", () => ({ EntryView: () => <p>Agent graph</p> }));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: [], known: {} }) };
});
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../presets/ModelPicker.js", async (original) => ({ ...(await original<typeof import("../presets/ModelPicker.js")>()), ModelPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));

const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
const { StudioConnection } = await import("../connection/connection.js");
const { ChatScreen } = await import("./ChatScreen.js");
const { EntryScreen } = await import("../app/EntryScreen.js");

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 2, loadErrors: 0 }, capabilities: ["runs", "prices"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const ENTRY = {
  id: "travel-desk", kind: "agent", label: "Travel Desk", source: { module: "./travel-desk.ts", export: null }, status: "ready", loadError: null,
  runnable: true, default: false, fingerprint: "sha256:x"
};
const FROM = "#/t/thread-1?run=run_planner_1&step=2";
const CHILD = "run_travel_1";
const CHILD_TRACE = `/studio/v1/runs/${CHILD}/trace-tree`;
const ASKED_BY = { runId: "run_planner_1", callId: "ask-1", agentId: "trip-planner", agentName: "Trip Planner" };
const at = "2026-11-27T12:00:00.000Z";
const timing = { startedAt: at, endedAt: at, offsetMs: 0, durationMs: 0, nodeId: "travel-desk", occurrence: 1, status: "succeeded" };
const tokens = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const cost = { usd: null, pricedCalls: 0, unpriced: [] };
const TREE = {
  runId: CHILD, live: false, status: "succeeded", contentLane: "local", throughSeq: 4, startedAt: at, endedAt: at,
  wallMs: 0, agentMs: 0, humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: 1, tokens, cost, askedBy: ASKED_BY,
  nodes: [
    { ...timing, kind: "step", id: "step1", parentId: null, nodeKind: "agent", agentMs: 0, humanWaitMs: 0, modelCalls: 0, toolCalls: 1, tokens, cost },
    { ...timing, kind: "tool", id: "tool1", parentId: "step1", call: { callId: "tool1", toolName: "traveller_notes", status: "succeeded" } }
  ]
};
const link = (from: string) => parseRoute(askedRunHref({ agentId: "travel-desk", runId: CHILD }, from)!) as GraphRoute;

let root: Root | undefined;
let host: HTMLElement | undefined;
let getRun: ReturnType<typeof vi.fn>;
let send: ReturnType<typeof vi.fn>;
let getEntry: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function open(route: GraphRoute, { chat = false, trace = async (): Promise<unknown> => TREE } = {}): Promise<void> {
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  getEntry = vi.fn(async () => chat ? ENTRY : notFound());
  vi.spyOn(connection.api, "entry").mockImplementation(getEntry as never);
  vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: [] });
  send = vi.fn(async (method: string, path: string) => {
    if (method === "GET" && path === CHILD_TRACE) return trace();
    if (method === "GET" && path === "/studio/v1/prices") return { prices: [], file: ".omega/studio/prices.json", problem: null };
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  vi.spyOn(connection.api, "send").mockImplementation(send as never);
  vi.spyOn(connection.api, "chat").mockRejectedValue(new StudioClientError(404, "not_found", "Not found"));
  getRun = vi.fn(notFound);
  vi.spyOn(connection.api, "getRun").mockImplementation(getRun as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const Screen = chat ? ChatScreen : EntryScreen;
  await act(async () => {
    root!.render(
      <ConnectionProvider connection={connection}>
        <Screen route={route} entryId="travel-desk" theme="light" onThreadChange={() => undefined}
          navigate={() => undefined} />
      </ConnectionProvider>
    );
  });
  if (!chat) {
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host!.querySelector('[data-testid="trace-count"], [data-testid="run-gone"]')).not.toBeNull();
    }, { timeout: 2000 });
  } else {
    for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

const said = (testId: string) => (host!.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "").replace(/\s+/g, " ").trim();
const notFound = async () => { throw new StudioClientError(404, "run_not_found", "Run not found"); };

describe("an asked agent's run in Studio", () => {
  it("an asked run without a Studio entry shows its own steps and links back to the asking turn", async () => {
    await open(link(FROM));
    expect(send).toHaveBeenCalledWith("GET", CHILD_TRACE);
    expect(getEntry).not.toHaveBeenCalled();
    expect(getRun).not.toHaveBeenCalled();
    expect(host!.querySelector("h1")?.textContent).toBe("Travel desk's run · asked by Trip Planner (ask-1)");
    expect(host!.querySelector('[data-kind="step"]')).not.toBeNull();
    expect(host!.querySelector('[data-kind="tool"][data-name="traveller_notes"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="chat-view"]')).toBeNull();
    expect(host!.textContent).not.toContain("ask_agent");
    expect(host!.querySelector('[data-testid="asked-run-back"]')?.getAttribute("href")).toBe(FROM);
  });

  it("a trace without an asking call keeps the generic heading", async () => {
    const { askedBy: _askedBy, ...trace } = TREE;
    await open(link(FROM), { trace: async () => trace });
    expect(host!.querySelector("h1")?.textContent).toBe("Run trace");
  });

  it("a model row in the asked run does not offer project price changes", async () => {
    const model = "scripted-model";
    const unpriced = { ...cost, unpriced: [{ model, calls: 1, reason: "no-price", pricedNow: false }] };
    const modelNode = { ...timing, kind: "model", id: "model1", parentId: "step1", tokens, cost: unpriced,
      call: { callId: "model1", model, turn: 0, startedAt: at, durationMs: 0, usage: null, costUsd: null, toolCalls: [], content: null } };
    await open(link(FROM), { trace: async () => ({ ...TREE, modelCalls: 1, cost: unpriced, nodes: [...TREE.nodes, modelNode] }) });
    const row = host!.querySelector<HTMLElement>('[data-kind="model"][data-testid="trace-span"]')!;
    expect(row.textContent).toContain("no token counts reported");
    await act(async () => { row.click(); });
    expect(host!.querySelector('[data-testid="model-price"]')).toBeNull();
    expect(send.mock.calls).toEqual([["GET", CHILD_TRACE]]);
  });

  it("the trace points to the server's asking run when the origin names a different run", async () => {
    await open(link("#/t/unrelated?run=run_other"));
    const back = host!.querySelector('[data-testid="asked-run-back"]')?.getAttribute("href") ?? "";
    expect(parseRoute(back)).toMatchObject({ entryId: "trip-planner", runId: "run_planner_1", view: "trace" });
  });

  it("a missing child trace keeps the direct route to the asking turn without opening a chat", async () => {
    const legacy = parseRoute(`#/e/travel-desk?run=${CHILD}&from=${encodeURIComponent(FROM)}`) as GraphRoute;
    await open(legacy, { trace: notFound });
    const note = host!.querySelector('[data-testid="run-gone"][data-asked="true"]')!;
    expect(note.querySelector("p")?.textContent).toContain(`Run ${CHILD} was not found on this server (HTTP 404).`);
    expect(note.querySelector("p")?.textContent).toContain("If you copied an internal agent run ID from a trace file, use the enclosing workflow run ID instead.");
    expect(note.querySelector("details")?.textContent).toContain("omega trace list --trace-file <path>");
    expect(note.querySelector('a[href="#/"]')?.textContent).toBe("Find conversations in Studio");
    expect(note.querySelector('[data-testid="asked-run-back"]')?.getAttribute("href")).toBe(FROM);
    expect(host!.querySelector('[data-testid="chat-view"]')).toBeNull();
  });

  it("a missing standalone trace leads back to Studio conversations with technical help closed", async () => {
    const standalone = parseRoute(`#/e/travel-desk?run=${CHILD}&view=trace`) as GraphRoute;
    await open(standalone, { trace: notFound });
    const note = host!.querySelector('[data-testid="run-gone"][data-gone="not-found"]')!;
    const lead = note.querySelector("p");
    expect.soft((lead ?? note).textContent).toContain(
      `Run ${CHILD} was not found on this server (HTTP 404). If you copied an internal agent run ID from a trace file, use the enclosing workflow run ID instead. If you know which conversation made the ask, reopen it in Studio and check the asking turn's tool row.`
    );
    expect.soft(note.querySelector('a[href="#/"]')?.textContent).toBe("Find conversations in Studio");
    expect.soft(note.querySelector('[data-testid="asked-run-back"]')).toBeNull();
    const details = note.querySelector("details");
    expect.soft(details?.querySelector("summary")?.textContent).toBe("Technical details");
    expect.soft(details?.open).toBe(false);
    expect.soft((lead ?? note).textContent).not.toContain("omega trace get --run");
    expect.soft(details?.textContent).toContain("Find the asking workflow run ID with omega runs list --json on this server.");
    expect.soft(details?.textContent).toContain("Studio opens the enclosing workflow run by its workflow run ID.");
    expect.soft(details?.textContent).toContain("omega trace get --run <asking workflow run id> --tree");
    expect.soft(details?.textContent).toContain("omega trace list --trace-file <path>");
    expect.soft(details?.textContent).toContain("omega trace get <trace-id> --trace-file <path>");
  });

  it("a route with no run, or a run of one of its conversations, opens the chat as before", async () => {
    await open({ kind: "entry", entryId: "travel-desk", runId: undefined, xray: 0 }, { chat: true });
    expect(getRun).not.toHaveBeenCalled();
    expect(said("chat-empty")).toBe("Say something to Travel Desk.");
    expect(host!.querySelector('[data-testid="run-gone"]')).toBeNull();
    await act(async () => { root!.unmount(); });
    host!.remove(); root = undefined;

    await open({ kind: "thread", threadId: "th-1", runId: "run_travel_1", xray: 0, from: FROM }, { chat: true });
    expect(getRun).not.toHaveBeenCalled();
    expect(host!.querySelector('[data-testid="run-gone"]')).toBeNull();
  });
});
