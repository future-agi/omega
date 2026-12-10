// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { StudioEntry, StudioInfo, StudioTraceTree } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EntryScreen } from "../app/EntryScreen.js";
import { parseRoute } from "../router/routes.js";
import { askedRunHref } from "./AskedRunLink.js";

vi.mock("../app/EntryView.js", () => ({ EntryView: () => <p>Agent graph</p> }));

const at = "2026-11-27T10:00:00.000Z";
const runId = "run_travel_desk";
const from = "#/t/thread_trip?run=workflow_run_trip_planner";
const tokens = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const cost = { usd: null, pricedCalls: 0, unpriced: [] };
const question = "Which seat and trains does Rowan Vale take to and from Lisbon?";
const tree: StudioTraceTree = {
  runId, status: "succeeded", contentLane: "local", live: false, throughSeq: 4, startedAt: at, endedAt: at,
  wallMs: 0, agentMs: 0, humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: 0, tokens, cost,
  askedBy: { runId: "workflow_run_trip_planner", callId: "ask-3", agentId: "trip-planner", agentName: "Trip Planner", ...{ question } },
  nodes: [{ kind: "step", id: "step:travel-desk:1", nodeId: "travel-desk", parentId: null, occurrence: 1, status: "succeeded", nodeKind: "agent",
    startedAt: at, endedAt: at, offsetMs: 0, durationMs: 0, input: null, output: null, error: null, agentMs: 0, humanWaitMs: 0,
    modelCalls: 0, toolCalls: 0, tokens, cost }]
};
const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "trips", source: "manifest", entries: 2, loadErrors: 0 }, capabilities: ["runs", "trace"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const entry = {
  id: "travel-desk", kind: "agent", label: "Travel Desk", source: { module: "./travel.ts", export: null }, status: "ready", loadError: null,
  runnable: true, default: false, fingerprint: "sha256:travel"
} satisfies StudioEntry;

it.each(["travel-desk", "payroll"])("names the asked agent and sending ask in the child trace heading (route entry %s)", async (routeEntry) => {
  const globals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const was = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "entry").mockResolvedValue(entry);
  vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: [entry] });
  vi.spyOn(connection.api, "send").mockImplementation(async (_method, pathname) => {
    if (pathname === `/studio/v1/runs/${runId}/trace-tree`) return tree as never;
    throw new Error(`Unexpected request to ${pathname}`);
  });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network request"); }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const asked = { agentId: routeEntry, agentName: entry.label, runId };
    const route = parseRoute(askedRunHref(asked, from)!);
    if (route.kind !== "entry") throw new Error("Expected a link to the asked agent's entry trace");
    await act(async () => {
      root.render(<ConnectionProvider connection={connection}>
        <EntryScreen route={route} entryId={routeEntry} theme="light" onThreadChange={() => undefined} navigate={() => undefined} />
      </ConnectionProvider>);
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector('[data-testid="trace-count"]')).not.toBeNull();
      expect(host.querySelector("h1")?.textContent).toBe("Travel Desk's run · asked by Trip Planner (ask-3)");
      expect(host.textContent).toContain(`Question: “${question}”`);
      expect(host.querySelector('[data-testid="asked-run-back"]')?.textContent).toBe("Open the turn that asked (workflow run workflow_run_trip_planner)");
    });
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (was === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
    else globals.IS_REACT_ACT_ENVIRONMENT = was;
  }
});
