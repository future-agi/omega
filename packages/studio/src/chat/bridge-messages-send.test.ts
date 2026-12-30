// Chat send on a LangGraph bridge entry whose state holds `messages` (LangGraph Studio's chat mode): a sent message
// starts a run on the thread whose input appends one human message, in LangChain's serialized form, to `messages`,
// through Studio's ordinary thread-run start and its busy rules. The thread is append-only: edit, retry and a send
// after an earlier reply are refused. A bridge entry with no messages channel, or one that is not LangGraph, keeps
// the refusal chat gives any entry that is not an agent. The entry runs in this process against a scripted
// omega-bridge/1 answer (no agent process needed); the test reads the run requests the bridge was sent.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import {
  BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest
} from "@omega/studio-adapter-bridge";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

/** A MessagesState graph's input schema, as LangGraph's get_input_jsonschema describes it. */
const MESSAGES_SCHEMA: JsonObject = {
  type: "object", title: "LangGraphInput",
  properties: { messages: { type: "array", title: "Messages", items: { type: "object" } } }, required: ["messages"]
};
const NO_MESSAGES_SCHEMA: JsonObject = { type: "object", properties: { question: { type: "string" } } };

const LANGGRAPH: BridgeDescribedEntry = {
  id: "graph", label: "Graph", framework: "langgraph", inputSchema: MESSAGES_SCHEMA, state: "native", streams: ["message"],
  interrupts: false, requiredEnv: []
};

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

/** omega-bridge/1 as a process would answer a run; every run request is kept. `hold` keeps the next run open. */
function scriptedClient() {
  const requests: BridgeRunRequest[] = [];
  let hold: { entered: () => void; until: Promise<void> } | undefined;
  let pauseNext = false;
  const client = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/omega-bridge/v1/runs") && init.method === "POST") {
      const request = JSON.parse(String(init.body)) as BridgeRunRequest;
      requests.push(request);
      const held = hold;
      hold = undefined;
      if (held !== undefined) { held.entered(); await held.until; }
      if (pauseNext) {
        pauseNext = false;
        return new Response('event: interrupt\ndata: {"value":{"question":"Approve?"}}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const output = { messages: [{ type: "ai", content: `reply ${String(requests.length)}` }] };
      return new Response(`event: final\ndata: ${JSON.stringify({ output })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(init.method === "DELETE" ? { status: "forgotten" } : {});
  });
  const holdNext = () => {
    const entered = barrier(), until = barrier();
    hold = { entered: entered.release, until: until.promise };
    return { entered: entered.promise, release: until.release };
  };
  return { bridge: client, requests, holdNext, interruptNext: () => { pauseNext = true; } };
}

async function serve(entry: BridgeDescribedEntry = LANGGRAPH) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const scripted = scriptedClient();
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-chat-send-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = bridgeDataRoot(root, process.env);
  const value = { omegaBridgeEntry: true as const, entry, client: scripted.bridge, threads: new BridgeThreadStore(dataRoot, entry.id), hidden: [], lastLine: () => "" };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  // As the project loader lists a described entry: its framework and input schema beside the loaded body.
  const server = await startStudioServer({ devStore, project: { root, name: "Bridged", source: "manifest", secretValues: [], entries: [{
    id: entry.id, kind: "bridge", label: entry.label, source: { module: "./omega.studio.json#bridge", export: entry.id },
    framework: entry.framework, ...(entry.inputSchema === undefined ? {} : { inputSchema: entry.inputSchema }), body: bridgeEntryKind.load(value)
  }] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), devStore, ...scripted };
}

const appendOnly = expect.objectContaining({ status: 409, message: expect.stringContaining("append-only") });
const notAgent = expect.objectContaining({ status: 409, code: "entry_unavailable", message: expect.stringContaining("chat is for agent entries") });

describe("chat send on a LangGraph MessagesState thread", () => {
  it("starts a run on the thread whose input appends the message as a human message", async () => {
    const { client, requests } = await serve();
    const thread = await client.createThread({ entryId: "graph" });
    const first = await client.sendChatMessage(thread.id, { message: "hello" });
    expect(first.status).toBe("succeeded");
    expect(first.threadId).toBe(thread.id);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ entryId: "graph", threadId: thread.id, input: { messages: [{ type: "human", content: "hello" }] } });
    // Each send appends only its own message: the graph's messages reducer keeps the thread's earlier ones.
    const second = await client.sendChatMessage(thread.id, { message: "and again" });
    expect(second.status).toBe("succeeded");
    expect(requests[1]!.input).toEqual({ messages: [{ type: "human", content: "and again" }] });
    expect((await client.threadRuns(thread.id)).runs.map(run => run.id).sort()).toEqual([first.id, second.id].sort());
  });

  it("a send with an image appends one human message of its text then an image_url data URL, read past the 200,000-byte body cap with and without an idempotency key", async () => {
    const { client, requests } = await serve();
    const data = "A".repeat(400_000);
    const expected = { messages: [{ type: "human", content: [
      { type: "text", text: "What is in this picture?" }, { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }
    ] }] };
    const send = { message: "What is in this picture?", images: [{ mediaType: "image/png" as const, data }] };
    const thread = await client.createThread({ entryId: "graph" });
    expect((await client.sendChatMessage(thread.id, send)).status).toBe("succeeded");
    expect((await client.sendChatMessage(thread.id, send, { idempotencyKey: "k-images-1" })).status).toBe("succeeded");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.input).toEqual(expected);
    expect(requests[1]!.input).toEqual(expected);
    await client.sendChatMessage(thread.id, { message: "text only" });
    expect(requests[2]!.input).toEqual({ messages: [{ type: "human", content: "text only" }] });
  });

  it("takes a send after the thread's newest run, and refuses one after an earlier run", async () => {
    const { client, requests } = await serve();
    const thread = await client.createThread({ entryId: "graph" });
    const first = await client.sendChatMessage(thread.id, { message: "one", after: null });
    const second = await client.sendChatMessage(thread.id, { message: "two", after: first.id });
    expect(second.status).toBe("succeeded");
    await expect(client.sendChatMessage(thread.id, { message: "branch", after: first.id })).rejects.toEqual(appendOnly);
    await expect(client.sendChatMessage(thread.id, { message: "branch", after: null })).rejects.toEqual(appendOnly);
    expect(requests).toHaveLength(2);
  });

  it("refuses edit and retry: the thread is append-only", async () => {
    const { client, requests } = await serve();
    const thread = await client.createThread({ entryId: "graph" });
    const first = await client.sendChatMessage(thread.id, { message: "one" });
    await expect(client.retryChatReply(thread.id, first.id)).rejects.toEqual(appendOnly);
    await expect(client.editChatMessage(thread.id, "chat_turn_any", { message: "edited" })).rejects.toEqual(appendOnly);
    expect(requests).toHaveLength(1);
  });

  it("refuses a send while a run of the thread is still answering", async () => {
    const { client, requests, holdNext } = await serve();
    const thread = await client.createThread({ entryId: "graph" });
    const held = holdNext();
    const first = client.sendChatMessage(thread.id, { message: "one" });
    // A refused send settles `first` before the bridge is reached: fail on that refusal, not on a timeout.
    await Promise.race([held.entered, first]);
    await expect(client.sendChatMessage(thread.id, { message: "two" })).rejects.toEqual(expect.objectContaining({ status: 409, code: "thread_busy" }));
    held.release();
    expect((await first).status).toBe("succeeded");
    expect(requests).toHaveLength(1);
  });

  it("refuses a send while the thread's newest run is paused at an interrupt, so the pause is not dropped", async () => {
    const { client, requests, interruptNext } = await serve({ ...LANGGRAPH, interrupts: true });
    const thread = await client.createThread({ entryId: "graph" });
    interruptNext();
    const first = await client.sendChatMessage(thread.id, { message: "one" });
    expect(first.status).toBe("waiting");
    const paused = expect.objectContaining({ status: 409, code: "thread_busy", message: expect.stringContaining("pending pause") });
    await expect(client.sendChatMessage(thread.id, { message: "two" })).rejects.toEqual(paused);
    await expect(client.sendChatMessage(thread.id, { message: "two", after: first.id })).rejects.toEqual(paused);
    expect(requests).toHaveLength(1);
  });

  it("keeps the refusal for a LangGraph entry with no messages channel and for a bridge entry that is not LangGraph", async () => {
    const { inputSchema: _schema, ...noSchema } = LANGGRAPH;
    // An inherited `messages` (not the schema's own field) and a non-array `messages` do not make a chat graph either.
    const inherited = { type: "object", properties: Object.create({ messages: { type: "array" } }) as JsonObject } as JsonObject;
    const stringMessages: JsonObject = { type: "object", properties: { messages: { type: "string" } } };
    const entries: BridgeDescribedEntry[] = [{ ...LANGGRAPH, inputSchema: NO_MESSAGES_SCHEMA }, { ...LANGGRAPH, framework: null }, noSchema,
      { ...LANGGRAPH, inputSchema: inherited }, { ...LANGGRAPH, inputSchema: stringMessages }];
    for (const entry of entries) {
      const { client, requests } = await serve(entry);
      const thread = await client.createThread({ entryId: "graph" });
      await expect(client.sendChatMessage(thread.id, { message: "hello" })).rejects.toEqual(notAgent);
      expect(requests).toHaveLength(0);
    }
  });
});

describe("a run started with text on a LangGraph MessagesState graph", () => {
  it("becomes the graph's next human message, as a channel message or client.run sends it", async () => {
    const { client, requests } = await serve();
    const thread = await client.createThread({ entryId: "graph" });
    expect((await client.runOnThread(thread.id, { entry: "graph", input: "hello" })).status).toBe("succeeded");
    expect((await client.runOnThread(thread.id, { entry: "graph", input: "and again" })).status).toBe("succeeded");
    expect(requests.map(request => request.input)).toEqual([
      { messages: [{ type: "human", content: "hello" }] }, { messages: [{ type: "human", content: "and again" }] }
    ]);
  });

  it("a channel message with a picture and a file becomes one human message with LangChain's content blocks", async () => {
    const { client, requests } = await serve();
    const input = [{ type: "text", text: "What is this?" }, { type: "image", data: "QUJD", mimeType: "image/png", filename: "a.png" },
      { type: "file", data: "REVG", mimeType: "application/pdf", filename: "b.pdf" }];
    expect((await client.run({ entry: "graph", input })).status).toBe("succeeded");
    expect(requests[0]!.input).toEqual({ messages: [{ type: "human", content: [
      { type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      { type: "file", base64: "REVG", mime_type: "application/pdf", filename: "b.pdf" }
    ] }] });
  });

  it("leaves the graph's own input, any other list and every other entry's text unchanged", async () => {
    const own = { messages: [{ type: "human", content: "mine" }], note: "kept" };
    const { client, requests } = await serve();
    await client.run({ entry: "graph", input: own });
    await client.run({ entry: "graph", input: ["not", "parts"] });
    await client.run({ entry: "graph", input: [] });
    expect(requests.map(request => request.input)).toEqual([own, ["not", "parts"], []]);
    for (const entry of [{ ...LANGGRAPH, inputSchema: NO_MESSAGES_SCHEMA }, { ...LANGGRAPH, framework: "pydantic-ai" }] as BridgeDescribedEntry[]) {
      const other = await serve(entry);
      await other.client.run({ entry: "graph", input: "hello" });
      expect(other.requests[0]!.input).toBe("hello");
    }
  });
});

/**
 * Runs `during` exactly while the send's `nth` read of `runId` from the run store is awaited (an await window of the
 * async seam), once: the read settles on a later tick, as on a network store.
 */
function duringRead(devStore: StudioDevStore, runId: string, nth: number, during: () => Promise<void>): void {
  const index = devStore.runStore.index;
  const read = index.get.bind(index);
  let seen = 0;
  (index as { get: typeof index.get }).get = async (id) => {
    if (id === runId && (seen += 1) === nth) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      await during();
    }
    return read(id);
  };
  cleanups.push(() => { (index as { get?: typeof index.get }).get = undefined; delete (index as { get?: unknown }).get; return Promise.resolve(); });
}

describe("chat send on a LangGraph thread: the run store's await windows", () => {
  /** Starts a run of the thread from the thread runs route and holds it at the bridge until it is linked. */
  async function otherRouteStarts(parts: Awaited<ReturnType<typeof serve>>, threadId: string) {
    const held = parts.holdNext();
    const started = parts.client.runOnThread(threadId, { input: { messages: [{ type: "human", content: "other" }] } });
    await held.entered;
    while ((await parts.devStore.runStore.index.list()).length < 2) await new Promise<void>((resolve) => { setImmediate(resolve); });
    return { started, release: held.release };
  }

  it("a run another route starts while the send's pre-check reads the newest run makes the send busy", async () => {
    const parts = await serve();
    const thread = await parts.client.createThread({ entryId: "graph" });
    const first = await parts.client.sendChatMessage(thread.id, { message: "one" });
    let other: Awaited<ReturnType<typeof otherRouteStarts>> | undefined;
    duringRead(parts.devStore, first.id, 1, async () => { other = await otherRouteStarts(parts, thread.id); });
    const sent = await parts.client.sendChatMessage(thread.id, { message: "two" }).then((run) => run, (error: unknown) => error);
    other!.release();
    await other!.started;
    expect(sent).toEqual(expect.objectContaining({ status: 409, code: "thread_busy" }));
    expect(parts.requests).toHaveLength(2);
    expect(parts.devStore.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_chat_starts").get()?.n).toBe(0);
  });

  it("a run another route starts while the reserved send re-reads the newest run makes the send busy", async () => {
    const parts = await serve();
    const thread = await parts.client.createThread({ entryId: "graph" });
    const first = await parts.client.sendChatMessage(thread.id, { message: "one" });
    let other: Awaited<ReturnType<typeof otherRouteStarts>> | undefined;
    duringRead(parts.devStore, first.id, 2, async () => { other = await otherRouteStarts(parts, thread.id); });
    const sent = await parts.client.sendChatMessage(thread.id, { message: "two" }).then((run) => run, (error: unknown) => error);
    other!.release();
    await other!.started;
    expect(sent).toEqual(expect.objectContaining({ status: 409, code: "thread_busy" }));
    expect(parts.requests).toHaveLength(2); // Never a chat run beside the other route's run on one MessagesState thread.
    expect(parts.devStore.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_chat_starts").get()?.n).toBe(0);
  });

  it("a send after the newest run is refused when another run finished while the reserved send checked it", async () => {
    const parts = await serve();
    const thread = await parts.client.createThread({ entryId: "graph" });
    const first = await parts.client.sendChatMessage(thread.id, { message: "one" });
    duringRead(parts.devStore, first.id, 2, async () => { await parts.client.runOnThread(thread.id, { input: { messages: [{ type: "human", content: "other" }] } }); });
    await expect(parts.client.sendChatMessage(thread.id, { message: "two", after: first.id })).rejects.toEqual(appendOnly);
    expect(parts.requests).toHaveLength(2);
  });
});
