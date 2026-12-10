// A chat reply's streamed text is the local content lane's (W5 x W10), over the real HTTP routes in one process:
// the real runner (through the module's own app.runWorkflow), Studio's SQLite dev store and the browser-safe
// client. The model is a gated function model (deterministic): it streams its reply as word pieces and can be held
// after the second piece, so the chat is read while a manifest env value is half streamed. Served projections must
// apply the lane's cross-piece masking; resumable local records and execution history deliberately remain raw.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink, REDACTED_PLACEHOLDER, tool, type ModelProvider, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient, studioChatStreamPieceOf, withStudioToken, type StudioChatAgentMessage, type StudioContentLane, type StudioNodeCalls
} from "@omega/studio-protocol";
import { readFrames } from "../../e2e/run-protocol-project.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadChatAgentEntry } from "./agent-kind.js";
import { studioChatTranscriptHash } from "./transcript.js";

/** A manifest env value (>= 8 characters, so it is redacted) the model streams over four word pieces. */
const SPLIT = "alpha bravo charlie delta";
const REPLY = `Say ${SPLIT} now.`;
const REDACTED_REPLY = `Say ${REDACTED_PLACEHOLDER} now.`;
const WORDS = /alpha|bravo|charlie/;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const textOf = (content: ModelRequest["messages"][number]["content"]) => (typeof content === "string" ? content : JSON.stringify(content));

/** The gated function model (deterministic): `hold()` stops the next reply after its second streamed piece. */
function gatedModel() {
  const inner = functionModel({
    id: "chat-lane-gated-function-deterministic", stream: true,
    respond: (request) => {
      const toolMessage = request.messages.find((message) => message.role === "tool");
      if (toolMessage !== undefined) return `Order status: ${textOf(toolMessage.content)}`;
      const last = textOf(request.messages.filter((message) => message.role === "user").at(-1)!.content);
      const order = last.match(/order (\d+)/)?.[1];
      return order === undefined ? REPLY : { content: "", toolCalls: [{ id: "call-order", name: "lookup_order", arguments: { order } }] };
    }
  });
  let gate: { readonly reached: () => void; readonly open: Promise<void> } | undefined;
  const model: ModelProvider = {
    ...inner,
    async *stream(request: ModelRequest) {
      let pieces = 0;
      for await (const event of inner.stream!(request)) {
        yield event;
        if (event.kind === "model.stream.delta" && (pieces += 1) === 2 && gate !== undefined) { gate.reached(); await gate.open; }
      }
    }
  };
  const hold = () => {
    let release!: () => void;
    let reached!: () => void;
    const at = new Promise<void>((resolve) => { reached = resolve; });
    gate = { reached, open: new Promise<void>((resolve) => { release = () => { gate = undefined; resolve(); }; }) };
    return { at, release };
  };
  return { model, hold, requests: inner.requests };
}

async function start(model: ModelProvider, contentLane?: StudioContentLane) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-lane-"));
  const lookupOrder = tool({
    name: "lookup_order", description: "Look up an order.", inputSchema: { order: "string" }, execute: ({ order }) => ({ order: String(order), status: "shipped" })
  });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", tools: [lookupOrder], memory: false });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "chat-lane-test", root: dir, source: "manifest", secretValues: [SPLIT],
    entries: [{
      id: "helper", kind: "agent", label: "helper", source: { module: "./helper.ts", export: "helper" },
      body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" })
    }]
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore, ...(contentLane === undefined ? {} : { contentLane }) });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  return { devStore, server, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

const reply = (messages: readonly { role: string }[]) => messages.filter((m): m is StudioChatAgentMessage => m.role === "agent").at(-1)!;

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  for (const stop = Date.now() + 10_000; Date.now() < stop; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const value = await read();
    if (value !== undefined) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("chat replies stream through the content lane (gated function model, deterministic)", () => {
  it("ROW28-R13 Calls holds an in-progress env prefix while the model is gated and masks the completed response without changing storage", async () => {
    const { model, hold } = gatedModel();
    const { client, devStore, server } = await start(model);
    const thread = await client.createThread({ entryId: "helper" });
    const held = hold();
    const running = await client.sendChatMessage(thread.id, { message: "What is the phrase?" }, { background: true });
    const calls = async (): Promise<StudioNodeCalls> => {
      const response = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(running.id)}/calls?nodeId=helper`, withStudioToken(server.token));
      expect(response.status).toBe(200);
      return await response.json() as StudioNodeCalls;
    };
    try {
      await held.at;
      // Calls deltas are timer-batched: wait until the raw secret prefix is actually durable before reading it.
      await until(async () => JSON.stringify(devStore.events.list(running.id).filter(({ event }) => event.kind === "studio.model.delta"))
        .includes("alpha ") ? true : undefined, "the durable Calls prefix");
      const live = await calls();
      expect(live.streaming).toMatchObject({ model: model.id, turn: 0, text: "Say " });
      expect(JSON.stringify(live)).not.toMatch(WORDS);
      const stored = devStore.events.list(running.id).map((item) => item.event);
      expect(JSON.stringify(stored.filter((event) => event.kind === "studio.model.delta"))).toContain("alpha ");
      // A second served read builds a fresh redactor and leaves the durable copy byte-for-byte intact.
      expect((await calls()).streaming).toEqual(live.streaming);
      expect(JSON.stringify(devStore.events.list(running.id).map((item) => item.event))).toBe(JSON.stringify(stored));
    } finally { held.release(); }
    await until(async () => ((await client.getRun(running.id)).status === "running" ? undefined : true), "the Calls response to end");
    const done = await calls();
    expect(done.streaming).toBeNull();
    const completed = done.calls.find((row) => row.kind === "model");
    expect(completed?.kind === "model" ? completed.call.content?.response : undefined).toBe(REDACTED_REPLY);
    expect(JSON.stringify(done)).not.toMatch(WORDS);
    expect(JSON.stringify(devStore.events.list(running.id).map((item) => item.event))).toContain(SPLIT);
  });

  it("fake-detector: an env value streamed over four pieces shows in no served chat read or stream; raw local records and model history stay intact", async () => {
    const { model, hold, requests } = gatedModel();
    const { client, devStore } = await start(model);
    const thread = await client.createThread({ entryId: "helper" });
    const held = hold();
    const running = await client.sendChatMessage(thread.id, { message: "What is the phrase?" }, { background: true });
    try {
      await held.at;
      // Raw Calls deltas are timer-batched; the model gate does not establish their persistence.
      await until(async () => JSON.stringify(devStore.events.list(running.id).filter(({ event }) => event.kind === "studio.model.delta"))
        .includes("alpha ") ? true : undefined, "the durable Calls prefix");
      // Held after "Say " and "alpha ": the chat shows what the served lane released, never the start of the value.
      const live = await until(async () => {
        const text = reply((await client.chat(thread.id)).transcript).text;
        return text === "" ? undefined : text;
      }, "the first released piece");
      expect(live).toBe("Say ");
      // Reading the served projection must not rewrite the raw local event log.
      expect(JSON.stringify(devStore.events.list(running.id).map((item) => item.event))).toContain("alpha ");
    } finally { held.release(); }
    await until(async () => ((await client.getRun(running.id)).status === "running" ? undefined : true), "the reply to end");
    const chat = await client.chat(thread.id);
    expect(reply(chat.transcript)).toMatchObject({ status: "succeeded", text: REDACTED_REPLY });
    expect(chat.transcriptHash).toBe(studioChatTranscriptHash(chat.transcript));
    // No body of the replayed run stream holds any part of the value; its chat pieces join to the reply as shown.
    const raw = await readFrames((onFrame) => client.streamRun(running.id, { onFrame, lastEventId: "0" }));
    expect(raw.map((frame) => frame.data).join("\n")).not.toMatch(WORDS);
    const pieces = raw.map((frame) => studioChatStreamPieceOf(JSON.parse(frame.data))).flatMap((piece) => (piece !== undefined && "delta" in piece ? [piece.delta] : []));
    expect(pieces.length).toBeGreaterThan(2);
    expect(pieces.join("")).toBe(REDACTED_REPLY);
    // Text is stored on the raw local content lane only, not duplicated into `metadata.chat`.
    const stored = devStore.events.list(running.id).map((item) => item.event);
    const storedBytes = JSON.stringify(stored);
    expect(storedBytes).toMatch(WORDS);
    // ROW28-L1 (fi-security stored-lane ruling): the stored lane copy masks only modelStream.text; the raw Calls
    // deltas and model call above keep the value for local inspection, and history uses raw step output below.
    expect(JSON.stringify(stored.filter((event) => event.kind === "workflow.model.stream"))).not.toMatch(WORDS);
    expect(stored.some((event) => JSON.stringify((event.metadata as { chat?: unknown } | undefined)?.chat ?? null).includes("delta"))).toBe(false);
    await client.sendChatMessage(thread.id, { message: "What is the phrase again?" });
    expect(requests.at(-1)!.messages.filter((message) => message.role === "assistant").map((message) => textOf(message.content)))
      .toContain(REPLY);
    expect(JSON.stringify(devStore.events.list(running.id).map((item) => item.event))).toBe(storedBytes);
  });

  it("the agent entry's messages frames carry its text (not null), and joined they equal the reply's output", async () => {
    const { model } = gatedModel();
    const { client } = await start(model);
    const thread = await client.createThread({ entryId: "helper" });
    const sent = await client.sendChatMessage(thread.id, { message: "What is the phrase?" });
    expect(sent.status).toBe("succeeded");
    const frames = await readFrames((onFrame) => client.streamRunModes(sent.id, ["messages"], { onFrame, lastEventId: "0" }));
    const messages = frames.filter((frame) => !frame.event.startsWith("studio."))
      .map((frame) => (JSON.parse(frame.data) as { data: { text: string | null; nodeId: string } }).data);
    expect(messages.length).toBe(REPLY.match(/\s*\S+\s*/g)!.length);
    expect(messages.every((message) => typeof message.text === "string" && message.nodeId === "helper")).toBe(true);
    expect(messages.map((message) => message.text).join("")).toBe(REDACTED_REPLY);
    expect(reply((await client.chat(thread.id)).transcript).text).toBe(REDACTED_REPLY);
  });

  it("--content-lane=off: a reply keeps no model text and no tool-call arguments with its events; the finished reply still reads whole", async () => {
    const { model } = gatedModel();
    const { client, devStore } = await start(model, "off");
    const thread = await client.createThread({ entryId: "helper" });
    const plain = await client.sendChatMessage(thread.id, { message: "What is the phrase?" });
    const order = await client.sendChatMessage(thread.id, { message: "where is order 7" });
    for (const run of [plain, order]) {
      expect(run.status).toBe("succeeded");
      const stored = devStore.events.list(run.id).map((item) => item.event).filter((event) => event.kind === "workflow.model.stream");
      expect(stored.length).toBeGreaterThan(1);
      for (const event of stored) {
        expect(event.modelStream).not.toHaveProperty("text");
        expect(event.metadata ?? {}).not.toHaveProperty("chat");
      }
      expect(JSON.stringify(stored)).not.toMatch(/alpha|"order":"7"/);
      const frames = await readFrames((onFrame) => client.streamRunModes(run.id, ["messages"], { onFrame, lastEventId: "0" }));
      const texts = frames.filter((frame) => !frame.event.startsWith("studio.")).map((frame) => (JSON.parse(frame.data) as { data: { text: unknown } }).data.text);
      expect(texts.length).toBeGreaterThan(0);
      expect(texts.every((text) => text === null)).toBe(true);
    }
    // The transcript reads the finished replies from their steps' outputs, as with the lane on.
    const chat = await client.chat(thread.id);
    const agents = chat.transcript.filter((m): m is StudioChatAgentMessage => m.role === "agent");
    expect(agents.map((m) => m.text)).toEqual([REDACTED_REPLY, `Order status: ${JSON.stringify({ order: "7", status: "shipped" })}`]);
    expect(agents[1]!.toolCalls).toEqual([
      { id: "call-order", name: "lookup_order", arguments: null, ok: true, result: { order: "7", status: "shipped" }, error: null }
    ]);
  });
});
