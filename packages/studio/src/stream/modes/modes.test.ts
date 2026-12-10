// Stream modes in one process: the real runner and dev store behind the real routes, read through the client.
// The models are function models (deterministic); the `talk` model streams three pieces.
import { afterEach, describe, expect, it } from "vitest";
import { STUDIO_LANGGRAPH_EVENT_KIND, STUDIO_STREAM_MODES, STUDIO_SUBGRAPH_EVENT_KIND, StudioClient, type StudioModeFrame, type StudioSseFrame, type StudioStreamMode } from "@omega/studio-protocol";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import {
  CUTOFF_SECRET, LEAKY_PIECES, LEAKY_SECRET, readFrames, startW5, TALK_ANSWER, TALK_PIECES, WITHDRAWN_PIECES, WITHDRAWN_SECRET, type W5Server
} from "../../../e2e/run-protocol-project.js";
import { studioModeFrames } from "./frames.js";

const servers: W5Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });
async function start(options: Parameters<typeof startW5>[0] = {}): Promise<W5Server> {
  const server = await startW5(options);
  servers.push(server);
  return server;
}

const modeFrames = (frames: readonly StudioSseFrame[]) => frames.filter((frame) => !frame.event.startsWith("studio."))
  .map((frame) => ({ id: frame.id, frame: JSON.parse(frame.data) as StudioModeFrame }));
const stream = (w5: W5Server, runId: string, modes: readonly StudioStreamMode[], subgraphs = true) =>
  readFrames((onFrame) => w5.client.streamRunModes(runId, modes, { onFrame, lastEventId: "0" }, subgraphs));

const B120_TASK_STATUS_EVENT = { kind: STUDIO_SUBGRAPH_EVENT_KIND, metadata: {
  source: "langgraph-task-status", ns: ["review[0]"], langgraph: { checkpointNs: "review:t1", taskId: "t2" },
  event: { kind: "workflow.step.started", nodeId: "plan", superstep: 0 }
} };
const B120_RAW_FRAME_MESSAGE = "Mode endpoint must not emit raw studio.subgraph frames";
function expectNoRawSubgraphFrames(frames: readonly StudioSseFrame[]): void {
  expect(frames.map(({ event }) => event), B120_RAW_FRAME_MESSAGE).not.toContain(STUDIO_SUBGRAPH_EVENT_KIND);
}

describe("Studio stream modes (function models, deterministic)", () => {
  it("values frames equal the persisted checkpoint states in order; updates frames hold only the node that finished", async () => {
    const w5 = await start();
    const run = await w5.client.run({ entry: "talk", input: "Which lane?" });
    expect(run.status).toBe("succeeded");
    const frames = modeFrames(await stream(w5, run.id, ["values", "updates"]));
    expect(new Set(frames.map(({ frame }) => frame.mode))).toEqual(new Set(["values", "updates"]));
    const history = await w5.client.checkpoints(run.id, { limit: 200 });
    const persisted = [...history.items].reverse().map((item) => ({ checkpointId: item.checkpoint.id, values: item.checkpoint.state }));
    const values = frames.filter(({ frame }) => frame.mode === "values").map(({ frame }) => frame.data as { checkpointId: string; values: unknown });
    expect(values.map(({ checkpointId, values: state }) => ({ checkpointId, values: state }))).toEqual(persisted);
    const finished = run.steps.filter((step) => step.status === "succeeded").map((step) => ({ [step.nodeId]: step.output ?? null }));
    const updates = frames.filter(({ frame }) => frame.mode === "updates").map(({ frame }) => frame.data as Record<string, unknown>);
    expect(updates.every((update) => Object.keys(update).length === 1)).toBe(true);
    expect(updates).toEqual(finished);
    // Only the last frame of a stored event carries its seq, and seqs only grow.
    const ids = frames.map(({ id }) => id).filter((id): id is string => id !== undefined).map(Number);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("fake-detector: messages for route join to its stored output byte for byte; custom frames carry what the model function sent", async () => {
    const w5 = await start();
    const run = await w5.client.run({ entry: "talk", input: "Which lane?" });
    const frames = modeFrames(await stream(w5, run.id, ["messages", "custom"]));
    expect(new Set(frames.map(({ frame }) => frame.mode))).toEqual(new Set(["messages", "custom"]));
    const messages = frames.filter(({ frame }) => frame.mode === "messages").map(({ frame }) => frame.data as { nodeId: string; text: string });
    expect(messages.map((message) => message.text)).toEqual(TALK_PIECES);
    const stored = (run.steps.find((step) => step.nodeId === "route")?.output as { content?: unknown } | undefined)?.content;
    expect(messages.filter((message) => message.nodeId === "route").map((message) => message.text).join("")).toBe(stored);
    expect(stored).toBe(TALK_ANSWER);
    expect(frames.filter(({ frame }) => frame.mode === "custom").map(({ frame }) => [frame.ns, frame.data]))
      .toEqual([[null, { name: "talk.thinking", data: { pieces: TALK_PIECES.length } }]]);
  });

  it("with the content lane off, messages frames carry no text and no stored model delta holds any (outputs keep theirs)", async () => {
    const w5 = await start({ contentLane: "off" });
    const run = await w5.client.run({ entry: "talk", input: "Which lane?" });
    const messages = modeFrames(await stream(w5, run.id, ["messages"])).map(({ frame }) => frame.data as { text: string | null });
    expect(messages).toHaveLength(TALK_PIECES.length);
    expect(messages.every((message) => message.text === null)).toBe(true);
    const raw = await readFrames((onFrame) => w5.client.streamRun(run.id, { onFrame, lastEventId: "0" }));
    const deltas = raw.map((frame) => JSON.parse(frame.data) as { modelStream?: Record<string, unknown> }).filter((event) => event.modelStream !== undefined);
    expect(deltas.length).toBeGreaterThan(TALK_PIECES.length);
    expect(deltas.every((event) => !("text" in event.modelStream!))).toBe(true);
  });

  it("an env value a model streams split over two pieces reaches no client whole or in halves; the pieces still join to the output", async () => {
    const w5 = await start();
    const expected = LEAKY_PIECES.join("").replace(LEAKY_SECRET, REDACTED_PLACEHOLDER);
    const halves = [LEAKY_PIECES[0]!.slice("key=".length), LEAKY_PIECES[1]!.slice(0, -2)];
    for (const entry of ["leaky", "leaky-nested"]) {
      const run = await w5.client.run({ entry, input: "go" });
      expect([entry, run.status]).toEqual([entry, "succeeded"]);
      const echoed = run.steps.find((step) => step.nodeId === (entry === "leaky" ? "echo" : "inner"))?.output;
      expect(JSON.stringify(echoed)).toContain(REDACTED_PLACEHOLDER);
      // messages: each piece up to where the value could be starting, the value redacted whole, and the "w5" the last
      // piece ends on (how the value starts) held until the answer's last event releases it; joined, the redacted answer.
      const messages = modeFrames(await stream(w5, run.id, ["messages"])).map(({ frame }) => (frame.data as { text: string | null }).text);
      expect([entry, messages]).toEqual([entry, ["key=", `${REDACTED_PLACEHOLDER}, `, "thanks, ", "w5"]]);
      expect([entry, messages.join("")]).toEqual([entry, expected]);
      // The raw stream and events mode carry the same text, and no body this server sent holds either half of the value.
      const raw = await readFrames((onFrame) => w5.client.streamRun(run.id, { onFrame, lastEventId: "0" }));
      const events = await stream(w5, run.id, ["events", "messages", "debug"]);
      const texts = (frames: readonly StudioSseFrame[]) => frames.map((frame) => JSON.parse(frame.data) as Record<string, unknown>)
        .map((event) => event.kind === STUDIO_SUBGRAPH_EVENT_KIND ? (event.metadata as { event: Record<string, unknown> }).event : event)
        .map((event) => (event.modelStream as { text?: string } | undefined)?.text ?? "").join("");
      expect([entry, texts(raw)]).toEqual([entry, expected]);
      for (const frames of [raw, events]) {
        const body = frames.map((frame) => frame.data).join("\n");
        for (const half of halves) expect([entry, half, body.includes(half)]).toEqual([entry, half, false]);
      }
    }
  });

  it("an answer cut off partway through an env value (a broken stream, a live router's retracted draft) sends no character of it", async () => {
    const w5 = await start();
    const longestStart = (body: string, secret: string) => { let k = secret.length; while (k > 0 && !body.includes(secret.slice(0, k))) k -= 1; return k; };
    for (const [entry, secret, status] of [["cutoff", CUTOFF_SECRET, "failed"], ["withdrawn", WITHDRAWN_SECRET, "succeeded"]] as const) {
      const run = await w5.client.run({ entry, input: "go" });
      expect([entry, run.status]).toEqual([entry, status]);
      const messages = modeFrames(await stream(w5, run.id, ["messages"])).map(({ frame }) => frame.data as { text: string | null; retracted?: true });
      const raw = await readFrames((onFrame) => w5.client.streamRun(run.id, { onFrame, lastEventId: "0" }));
      const modes = await stream(w5, run.id, ["events", "debug", "messages"]);
      // The raw stream replays the stored log, so this also covers the rows in the dev store.
      const body = [...raw, ...modes].map((frame) => frame.data).join("\n");
      expect([entry, longestStart(body, secret)]).toEqual([entry, 0]);
      if (entry === "cutoff") {
        expect(messages.map((message) => message.text)).toEqual(["key=", ""]);
        continue;
      }
      // The withdrawn draft is one messages frame with no text; the pieces after it join to the output byte for byte.
      const output = (run.steps.find((step) => step.nodeId === "echo")?.output as { content?: unknown } | undefined)?.content;
      expect(output).toBe(WITHDRAWN_PIECES.join("").replace(WITHDRAWN_SECRET, REDACTED_PLACEHOLDER));
      expect(messages.map((message) => message.retracted === true ? "<retracted>" : message.text))
        .toEqual(["key=", "", "<retracted>", "key=", `${REDACTED_PLACEHOLDER} end`]);
      const after = messages.slice(messages.map((message) => message.retracted === true).lastIndexOf(true) + 1);
      expect(Buffer.from(after.map((message) => message.text ?? "").join("")).equals(Buffer.from(String(output)))).toBe(true);
    }
  });

  it("nested graphs' events carry their namespace, live and in order; subgraphs=false leaves them out", async () => {
    const w5 = await start();
    const run = await w5.client.run({ entry: "nested", input: "go" });
    expect(run.status).toBe("succeeded");
    const tasks = modeFrames(await stream(w5, run.id, ["tasks"])).map(({ frame }) => frame);
    const started = tasks.filter((frame) => (frame.data as { phase: string }).phase === "started")
      .map((frame) => [frame.ns, (frame.data as { nodeId: string }).nodeId]);
    expect(started).toEqual([
      [[], "input"], [[], "outer"], [["outer"], "input"], [["outer"], "inner"], [["outer", "inner"], "input"],
      [["outer", "inner"], "note"], [["outer", "inner"], "done"], [["outer"], "done"], [[], "final"]
    ]);
    const parentOnly = modeFrames(await stream(w5, run.id, ["tasks"], false)).map(({ frame }) => frame);
    expect(parentOnly.every((frame) => frame.ns !== null && frame.ns.length === 0)).toBe(true);
    expect(parentOnly.length).toBeLessThan(tasks.length);
    // The raw stream holds the same nested events, stored in the run's own log.
    const raw = await readFrames((onFrame) => w5.client.streamRun(run.id, { onFrame, lastEventId: "0" }));
    expect(raw.filter((frame) => frame.event === STUDIO_SUBGRAPH_EVENT_KIND).length).toBeGreaterThan(0);
  });

  it("B120 delivers tagged LangGraph task status in the raw stream but not in any mode", async () => {
    const w5 = await start();
    const run = await w5.client.run({ entry: "talk", input: "Which lane?" });
    const native = { kind: STUDIO_LANGGRAPH_EVENT_KIND, metadata: { mode: "updates", ns: ["review:t1"], data: { plan: { x: 1 } } } };
    // Add the two bridge event shapes to the durable log this endpoint replays. Adapter collection is tested separately.
    const recorded = w5.devStore.events.list(run.id).map(({ event }) => event);
    w5.devStore.events.catchUp(run.id, [...recorded, B120_TASK_STATUS_EVENT, native]);
    const statusSeq = recorded.length + 1;
    const raw = await readFrames((onFrame) => w5.client.streamRun(run.id, { onFrame, lastEventId: "0" }));
    const taggedFrame = raw.find(({ id }) => id === String(statusSeq));
    expect(taggedFrame?.event).toBe(STUDIO_SUBGRAPH_EVENT_KIND);
    expect(JSON.parse(taggedFrame!.data)).toEqual(B120_TASK_STATUS_EVENT);
    const response = await stream(w5, run.id, STUDIO_STREAM_MODES);
    expectNoRawSubgraphFrames(response);
    const frames = modeFrames(response).map(({ frame }) => frame);
    expect(frames.filter(({ seq }) => seq === statusSeq)).toEqual([]);
    expect(frames).toContainEqual({ mode: "updates", runId: run.id, seq: statusSeq + 1, ns: native.metadata.ns, data: native.metadata.data });
  });

  it("B120 negative control: a stub mode endpoint emitting raw task status alongside updates fails the wire assertion", async () => {
    const runId = "stub-run";
    const updates: StudioModeFrame = { mode: "updates", runId, seq: 2, ns: ["review:t1"], data: { plan: { x: 1 } } };
    const client = new StudioClient({
      baseUrl: "http://studio.invalid", token: "synthetic-token",
      fetch: async () => new Response([
        `id: 1\nevent: ${STUDIO_SUBGRAPH_EVENT_KIND}\ndata: ${JSON.stringify(B120_TASK_STATUS_EVENT)}\n\n`,
        `id: 2\nevent: updates\ndata: ${JSON.stringify(updates)}\n\n`,
        `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId, status: "succeeded" })}\n\n`
      ].join(""), { headers: { "content-type": "text/event-stream" } })
    });
    const response = await readFrames((onFrame) => client.streamRunModes(runId, STUDIO_STREAM_MODES, { onFrame, lastEventId: "0" }));
    expect(() => expectNoRawSubgraphFrames(response)).toThrow(B120_RAW_FRAME_MESSAGE);
    // The old projection hid the leaked frame, leaving only the correct update.
    expect(modeFrames(response).map(({ frame }) => frame)).toEqual([updates]);
  });

  it("debug, events, checkpoints and tasks modes each come from stored events, and an unknown mode is refused", async () => {
    const w5 = await start();
    const run = await w5.client.run({ entry: "talk", input: "Which lane?" });
    const frames = modeFrames(await stream(w5, run.id, ["debug", "events", "checkpoints", "tasks"]));
    const raw = (await readFrames((onFrame) => w5.client.streamRun(run.id, { onFrame, lastEventId: "0" })))
      .filter((frame) => frame.id !== undefined).map((frame) => JSON.parse(frame.data) as Record<string, unknown>);
    expect(frames.filter(({ frame }) => frame.mode === "events").map(({ frame }) => frame.data)).toEqual(raw);
    expect(frames.filter(({ frame }) => frame.mode === "debug")).toHaveLength(raw.length);
    expect(frames.filter(({ frame }) => frame.mode === "checkpoints")).toHaveLength(raw.filter((event) => event.kind === "workflow.checkpointed").length);
    const response = await fetch(`${w5.server.url}/studio/v1/runs/${run.id}/stream?streamMode=everything`,
      { headers: { authorization: `Bearer ${w5.server.token}` } });
    expect(response.status).toBe(400);
  });

  it("projects one stored event into the frames of each mode asked for, in mode order", () => {
    const checkpoint = { id: "cp1", phase: "after_superstep", superstep: 0, state: { input: 1 }, nextNodeIds: ["a"], completedNodeIds: ["input"] };
    const frames = studioModeFrames("run1", 7, { kind: "workflow.checkpointed", checkpoint }, { modes: ["values", "updates", "checkpoints"], subgraphs: true });
    expect(frames.map((frame) => [frame.mode, frame.seq, frame.ns])).toEqual([["values", 7, []], ["checkpoints", 7, []]]);
    const nested = { kind: STUDIO_SUBGRAPH_EVENT_KIND, metadata: { ns: ["outer"], event: { kind: "workflow.step.started", nodeId: "x", superstep: 0 } } };
    expect(studioModeFrames("run1", 8, nested, { modes: ["tasks"], subgraphs: false })).toEqual([]);
    expect(studioModeFrames("run1", 8, nested, { modes: ["tasks"], subgraphs: true })[0])
      .toMatchObject({ ns: ["outer"], data: { nodeId: "x", phase: "started" } });
  });
});
