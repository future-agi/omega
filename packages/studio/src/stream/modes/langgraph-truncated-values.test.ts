// A Python LangGraph bridge run whose graph state grows past the stored part's size cap, through the real bridge run
// mapping (adapter-bridge events.ts, over a fake transport) into the `values` and `updates` mode frames: a part stored
// as a truncated marker is never served as the graph's state or as a node's update, and the run's last `values` frame
// is the graph's real final state.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentWorkflowStreamEvent, JsonObject, JsonValue } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeWorkflow, executeBridgeRun, parseDescription } from "@omega/studio-adapter-bridge";
import { studioModeFrames } from "./frames.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sse = (frames: readonly [string, JsonObject][]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");

async function stored(frames: readonly [string, JsonObject][]): Promise<JsonObject[]> {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "langgraph-truncated-")); roots.push(root);
  const body = sse(frames);
  const client = new BridgeClient({ port: 1, token: "truncated-test-only" },
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const events: AgentWorkflowStreamEvent[] = [];
  const output = await executeBridgeRun({ entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" },
    bridgeWorkflow(entry), { prompt: "p" }, { onEvent: (event) => { events.push(event); } });
  expect(output.status).toBe("succeeded");
  return events as unknown as JsonObject[];
}

const modeData = (events: readonly JsonObject[], mode: "values" | "updates"): JsonValue[] =>
  events.flatMap((event, seq) => studioModeFrames("run", seq, event, { modes: [mode], subgraphs: false })).map((frame) => frame.data);

it("never serves a truncated part as values or updates, and ends values with the graph's real final state", async () => {
  const history = "h".repeat(300 * 1024);
  const final = { prompt: "p", history, answer: "a" };
  const events = await stored([
    ["native", { mode: "values", ns: [], data: { prompt: "p" } }],
    ["native", { mode: "updates", ns: [], data: { retrieve: { history } } }],
    ["native", { mode: "values", ns: [], data: { prompt: "p", history } }],
    ["native", { mode: "updates", ns: [], data: { answer: { answer: "a" } } }],
    ["native", { mode: "values", ns: [], data: final }],
    ["final", { output: final }]
  ]);
  const values = modeData(events, "values") as Array<{ values: JsonValue }>;
  const updates = modeData(events, "updates");
  expect(JSON.stringify(values)).not.toContain("truncated");
  expect(JSON.stringify(updates)).not.toContain("truncated");
  expect(values[0]).toEqual({ checkpointId: null, superstep: null, values: { prompt: "p" } });
  expect(values.at(-1)!.values).toEqual(final);
  expect(updates).toEqual([{ answer: { answer: "a" } }]);
});

it("serves the later real values part when only an earlier one was truncated", async () => {
  const final = { prompt: "p", answer: "a" };
  const events = await stored([
    ["native", { mode: "values", ns: [], data: { prompt: "p", history: "h".repeat(300 * 1024) } }],
    ["native", { mode: "values", ns: [], data: final }],
    ["final", { output: final }]
  ]);
  const values = modeData(events, "values") as Array<{ values: JsonValue }>;
  expect(values.map((frame) => frame.values)).toEqual([final]);
});
