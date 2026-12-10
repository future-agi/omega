// fi-security P3 guard: LangGraph list content (text blocks) and ToolMessage text are redacted by the content lane BEFORE
// frames.ts shapes the served `messages` / `messages-tuple` frames, on every path that serves a run:
//   - an ordinary run's live events, as the follower sends them (run-follow.ts:49 `createLaneRedaction`, :63 `redactLane(...)`,
//     then mode-stream.ts:29 `studioModeFrames`);
//   - a checkpoint REPLAY's events (executeBridgeRun with `from`, same follower path);
//   - SAVED state: the stored events of a finished run read back through the same follower (run-follow.ts:90-104,
//     `devStore.events.list` / `record.streamEvents`), never the raw copy.
// The list-content rule itself is lane-redaction.ts (`Array.isArray(message.content)`, per-field redactor with the 8 KiB cap).
// Also: a multi-byte character split exactly at the 8 KiB ToolMessage text cut (events.ts) is never broken, and the piece is
// flagged `content_truncated`. Fixture frames and the real follower only; no Python process, provider or live Studio.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent, JsonObject, OmegaWorkflowResumeOptions } from "@omega/core";
import type { StudioRunStatus } from "@omega/studio-protocol";
import { BridgeClient, BridgeThreadStore, bridgeWorkflow, executeBridgeRun, parseDescription } from "@omega/studio-adapter-bridge";
import { StudioRunRegistry } from "../../active-runs.js";
import { StudioSecretValues } from "../../http/redaction.js";
import type { StudioServerState } from "../../routes/route.js";
import { readRunView } from "../../threads/run-views.js";
import { followStudioRun, type StudioRunSink } from "../run-follow.js";
import { studioModeFrames } from "./frames.js";

vi.mock("../../threads/run-views.js", () => ({ readRunView: vi.fn() }));

const SECRET = "QF4X-abcd1234efgh5678";
const HALVES = ["QF4X-abcd1234", "abcd1234", "efgh5678"];
const CAP = 8 * 1024;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sse = (frames: readonly [string, JsonObject][]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const metadata = { langgraph_node: "draft", langgraph_step: 1, tags: [] };
const REPLAYABLE = { checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1", pauseMarker: "marked-pause-v1" };

function mappedFrom(): OmegaWorkflowResumeOptions {
  const checkpoint: AgentWorkflowCheckpoint = {
    id: "omega-cp-1", phase: "after_superstep", superstep: 0, createdAt: new Date(0).toISOString(), completedNodeIds: [],
    scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["draft"],
    state: { input: { prompt: "p" }, bridge: { entryId: "graph", state: "native", sdkCheckpoint: { threadId: "t-1", checkpointNs: "", checkpointId: "sdk-1" } } }
  };
  return { checkpoint, previousSteps: [], previousCheckpoints: [checkpoint], sessionId: "t-1" } as OmegaWorkflowResumeOptions;
}

/** The RAW events a run (or a replay, with `replay`) stores for these bridge frames. */
async function stored(frames: readonly [string, JsonObject][], replay: boolean): Promise<AgentWorkflowStreamEvent[]> {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native", interrupts: true, ...(replay ? REPLAYABLE : {}) }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "langgraph-list-lanes-")); roots.push(root);
  const body = sse(frames);
  const client = new BridgeClient({ port: 1, token: "list-content-test-only" },
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const base = bridgeWorkflow(entry);
  const workflow = { ...base, metadata: { ...base.metadata, bridgeFramework: "langgraph", bridgeGraph: { nodes: [{ id: "draft" }] } } };
  const events: AgentWorkflowStreamEvent[] = [];
  const context = { entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" };
  const options = { onEvent: (event: AgentWorkflowStreamEvent) => { events.push(event); }, sessionId: "t-1" };
  const output = replay ? await executeBridgeRun(context, workflow, null, options, mappedFrom()) : await executeBridgeRun(context, workflow, { prompt: "p" }, options);
  expect(output.status).toBe("succeeded");
  return events;
}

/** What the real follower serves for `events` (a live run, or its stored copy), in the order it sends them. */
async function followed(events: readonly AgentWorkflowStreamEvent[], mode: "live" | "stored"): Promise<JsonObject[]> {
  vi.mocked(readRunView).mockReset().mockResolvedValue({ id: "A", status: "succeeded" as StudioRunStatus } as Awaited<ReturnType<typeof readRunView>>);
  const raw = events as unknown as JsonObject[];
  const registry = new StudioRunRegistry();
  const listeners = new Set<{ event: (event: JsonObject, seq: number) => void }>();
  const history = mode === "stored" ? raw : [raw[0]!];
  const state = { reads: { registry }, calls: { contentLane: "local" }, secrets: new StudioSecretValues([SECRET]),
    devStore: { runStore: { index: { get: () => ({ id: "A", status: "succeeded" }) },
      events: { count: () => history.length, list: (_id: string, after = 0) => history.map((event, index) => ({ seq: index + 1, event })).filter((item) => item.seq > after) } } }
  } as unknown as StudioServerState;
  if (mode === "live") {
    registry.active.set("A", { events: [raw[0]!], listen: (listener: { event: (event: JsonObject, seq: number) => void }) => { listeners.add(listener); return () => undefined; } } as never);
  }
  const served: JsonObject[] = [];
  const sink = { event: (_seq: number, event: JsonObject) => { served.push(event); }, replayed: () => undefined, end: () => undefined, error: () => undefined } satisfies StudioRunSink;
  const follower = followStudioRun(state, "A", 0, sink);
  try {
    await follower.ready;
    if (mode === "live") raw.slice(1).forEach((event, index) => { for (const listener of listeners) listener.event(event, index + 2); });
  } finally { follower.stop(); }
  return served;
}

const everyFrame = (served: readonly JsonObject[]) => JSON.stringify(served)
  + JSON.stringify(served.flatMap((event, seq) => studioModeFrames("A", seq, event, { modes: ["messages"], subgraphs: true })))
  + JSON.stringify(served.flatMap((event, seq) => studioModeFrames("A", seq, event, { modes: ["messages-tuple"], subgraphs: true })));

const piece = (chunk: JsonObject, text: string): [string, JsonObject] => ["native", { mode: "messages", ns: [], text, data: [{ type: "AIMessageChunk", id: "m1", tool_call_chunks: [], ...chunk }, metadata] }];
const SPLIT: readonly [string, JsonObject][] = [
  piece({ content: [{ type: "text", text: "say QF4X-abcd1234", index: 0 }] }, "say QF4X-abcd1234"),
  piece({ content: [{ type: "text", text: "efgh5678 ok", index: 0 }] }, "efgh5678 ok"),
  ["final", { output: {} }]
];

it.each([["an ordinary run", false, "live"], ["an ordinary run's saved copy", false, "stored"], ["a checkpoint replay", true, "live"], ["a checkpoint replay's saved copy", true, "stored"]] as const)(
  "list-content text blocks split across pieces are masked before frames.ts on %s", async (_label, replay, mode) => {
    const events = await stored(SPLIT, replay);
    const served = await followed(events, mode);
    const text = everyFrame(served);
    for (const half of HALVES) expect(text).not.toContain(half);
    expect(text).toContain("[redacted]");
    // The raw execution/durable copy is untouched: redaction is on the served copy only.
    for (const half of HALVES.slice(0, 1)) expect(JSON.stringify(events)).toContain(half);
  });

it("a multi-byte character split exactly at the 8 KiB ToolMessage cut is not broken, and the piece is flagged truncated", async () => {
  // 2-byte "é" starting at byte 8191: the cut at 8192 bytes lands inside it.
  const text = `${"a".repeat(CAP - 1)}é${"b".repeat(64)}`;
  expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(CAP);
  const events = await stored([piece({ type: "tool", id: "t1", name: "lookup", tool_call_id: "c1", status: "success" }, text), ["final", { output: {} }]], false);
  const pieces = events.filter((event) => (event.kind as string) === "workflow.model.stream");
  const message = ((pieces[0]!.metadata as JsonObject).langgraph as JsonObject).message as JsonObject;
  expect(message.content_truncated).toBe(true);
  const shown = String((pieces[0]!.modelStream as { text?: string }).text);
  expect(shown).not.toContain("�");
  expect(Buffer.byteLength(shown, "utf8")).toBeLessThanOrEqual(CAP);
  expect(shown).toBe("a".repeat(CAP - 1));
});
