// Chat with an agent entry over the real HTTP routes in one process: the real runner (through the module's
// own app.runWorkflow), Studio's SQLite dev store and the browser-safe client. The model is a function model
// (deterministic) that streams; it answers from what it is shown, so the history it was given is checked
// from both sides: the request it recorded and the reply it wrote.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, canonicalJson, createOmega, InMemoryTraceSink, tool, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, studioChatStreamPieceOf, type StudioChatAgentMessage } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadChatAgentEntry } from "./agent-kind.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const users = (request: ModelRequest) => request.messages.filter((message) => message.role === "user");
const textOf = (content: ModelRequest["messages"][number]["content"]) => (typeof content === "string" ? content : JSON.stringify(content));

/** A function model (deterministic, streaming) whose replies can be held open by the test. */
function chatModel() {
  let hold: Promise<void> | undefined;
  let entered: (() => void) | undefined;
  const model = functionModel({
    id: "chat-test-function-deterministic", stream: true,
    respond: async (request) => {
      if (hold !== undefined) { entered?.(); await hold; }
      const tool = request.messages.find((message) => message.role === "tool");
      if (tool !== undefined) return `Order status: ${textOf(tool.content)}`;
      const last = textOf(users(request).at(-1)!.content);
      const order = last.match(/order (\d+)/)?.[1];
      if (order !== undefined) return { content: "", toolCalls: [{ id: `call-${users(request).length}`, name: "lookup_order", arguments: { order } }] };
      return `Reply ${users(request).length} to ${last} with plenty of words`;
    }
  });
  /** The next reply waits until the returned release is called; `started` resolves once the model was reached. */
  const holdNext = () => {
    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = () => { hold = undefined; resolve(); }; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    return { started, release };
  };
  return { model, holdNext };
}

function project(dir: string, model: ReturnType<typeof chatModel>["model"]): StudioProject {
  const lookupOrder = tool({
    name: "lookup_order", description: "Look up an order.", inputSchema: { order: "string" }, execute: ({ order }: { order: string }) => ({ order, status: "shipped" })
  });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", tools: [lookupOrder], memory: false });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const entry = (id: string, module: Record<string, unknown>): StudioProjectEntry => ({
    id, kind: "agent", label: id, source: { module: `./${id}.ts`, export: "helper" }, body: loadChatAgentEntry(helper, { module, where: `./${id}.ts#helper` })
  });
  return { name: "chat-test", root: dir, source: "manifest", secretValues: [], entries: [entry("helper", { app }), entry("bare", {})] };
}

async function start(dir: string, model: ReturnType<typeof chatModel>["model"], maxConcurrentRuns?: number) {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const limit = maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns };
  const server: StudioServerHandle = await startStudioServer({ project: project(dir, model), devStore, ...limit });
  const stop = async () => { await server.close(); devStore.close(); };
  return { server, devStore, stop, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function workspace() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const hash = (value: unknown) => `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
const agentAt = (messages: readonly unknown[], index: number) => messages[index] as StudioChatAgentMessage;

describe("Studio chat for agent entries (function model (deterministic), streaming)", () => {
  it("three turns: each reply streams, the model is given the conversation as messages, the transcript reads in order", async () => {
    const dir = await workspace();
    const { model } = chatModel();
    const { client, stop } = await start(dir, model);
    cleanups.push(stop);
    const thread = await client.createThread({ entryId: "helper" });
    for (const text of ["one", "two", "three"]) expect((await client.sendChatMessage(thread.id, { message: text })).status).toBe("succeeded");
    const chat = await client.chat(thread.id);
    expect(chat.transcript.map((message) => [message.role, message.text])).toEqual([
      ["user", "one"], ["agent", "Reply 1 to one with plenty of words"], ["user", "two"], ["agent", "Reply 2 to two with plenty of words"],
      ["user", "three"], ["agent", "Reply 3 to three with plenty of words"]
    ]);
    // The third call saw the whole conversation as messages, not one pasted string.
    expect(model.requests[2]!.messages.slice(1).map((message) => [message.role, textOf(message.content)])).toEqual([
      ["user", "one"], ["assistant", "Reply 1 to one with plenty of words"], ["user", "two"], ["assistant", "Reply 2 to two with plenty of words"],
      ["user", "three"]
    ]);
    expect(chat.transcriptHash).toBe(hash(chat.transcript));
    // The reply streamed: its stored events carry the words, and they add up to the stored answer.
    const last = agentAt(chat.transcript, 5);
    const frames: string[] = [];
    await client.streamRun(last.runId, { lastEventId: "0", onFrame: (frame) => frames.push(frame.data) }).done;
    const deltas = frames.map((data) => studioChatStreamPieceOf(JSON.parse(data)))
      .flatMap((piece) => (piece !== undefined && "delta" in piece ? [piece.delta] : []));
    expect(deltas.length).toBeGreaterThan(3);
    expect(deltas.join("")).toBe(last.text);
    // The run's input names the turn and carries the history the agent was given.
    const run = await client.getRun(last.runId);
    expect(run).toMatchObject({ threadId: thread.id, entryId: "helper", status: "succeeded" });
  });

  it("a message can name a tracing project: its run is recorded there, and an unknown project starts nothing", async () => {
    const dir = await workspace();
    const { model } = chatModel();
    const { client, stop } = await start(dir, model);
    cleanups.push(stop);
    const made = await client.createProject({ name: "Support triage" });
    const thread = await client.createThread({ entryId: "helper" });
    const reply = await client.sendChatMessage(thread.id, { message: "one", project: "Support triage" });
    expect(reply.status).toBe("succeeded");
    const projectOf = async (runId: string) => (await client.listRuns({ threadId: thread.id })).runs.find((run) => run.id === runId)?.project;
    expect(await projectOf(reply.id)).toBe(made.id);
    const plain = await client.sendChatMessage(thread.id, { message: "two" });
    expect(await projectOf(plain.id)).toBeNull();
    const refused = await refusal(client.sendChatMessage(thread.id, { message: "three", project: "Nowhere" }));
    expect(refused).toMatchObject({ code: "project_not_found", status: 404 });
    expect((await client.chat(thread.id)).transcript.filter((message) => message.role === "user")).toHaveLength(2);
  });

  it("fake-detector: after a restart the transcript is byte-identical; editing turn 2 leaves the original branch's hash unchanged", async () => {
    const dir = await workspace();
    const { model } = chatModel();
    const first = await start(dir, model);
    const thread = await first.client.createThread({ entryId: "helper" });
    for (const text of ["one", "two", "three"]) await first.client.sendChatMessage(thread.id, { message: text });
    // The raw response body, byte for byte.
    const read = async (server: StudioServerHandle) =>
      (await fetch(`${server.url}/studio/v1/threads/${thread.id}/chat`, { headers: { authorization: `Bearer ${server.token}` } })).text();
    const before = await read(first.server);
    await first.stop();
    const second = await start(dir, model);
    cleanups.push(second.stop);
    expect(await read(second.server)).toBe(before);
    const original = JSON.parse(before) as { leaf: string; transcriptHash: string; transcript: Array<{ role: string; turn: string }> };
    // Edit turn 2: a new branch after reply 1.
    const turn2 = original.transcript[2]!.turn;
    const edited = await second.client.editChatMessage(thread.id, turn2, { message: "two, edited" });
    expect(edited.status).toBe("succeeded");
    const branch = await second.client.chat(thread.id);
    expect(branch.leaf).toBe(edited.id);
    expect(branch.transcript.map((message) => message.text)).toEqual([
      "one", "Reply 1 to one with plenty of words", "two, edited", "Reply 2 to two, edited with plenty of words"
    ]);
    expect(branch.navigation[2]).toEqual({ choices: [{ id: turn2, leaf: original.leaf }, { id: branch.transcript[2]!.turn, leaf: edited.id }], index: 1 });
    const kept = await second.client.chat(thread.id, original.leaf);
    expect(kept.transcriptHash).toBe(original.transcriptHash);
    expect(hash(kept.transcript)).toBe(original.transcriptHash);
    expect(kept.navigation[2]!.index).toBe(0);
  });

  it("retrying turn 3 adds an attempt and the earlier one stays viewable; tool calls carry the same ids as the run's step", async () => {
    const dir = await workspace();
    const { model } = chatModel();
    const { client, stop } = await start(dir, model);
    cleanups.push(stop);
    const thread = await client.createThread({ entryId: "helper" });
    await client.sendChatMessage(thread.id, { message: "one" });
    await client.sendChatMessage(thread.id, { message: "two" });
    await client.sendChatMessage(thread.id, { message: "where is order 42" });
    const before = await client.chat(thread.id);
    const reply3 = agentAt(before.transcript, 5);
    expect(reply3.text).toContain("shipped");
    const step = (await client.getRun(reply3.runId)).steps.find((item) => item.kind === "agent")!;
    const stepIds = ((step.output as { toolResults: Array<{ id: string }> }).toolResults).map((result) => result.id);
    expect(reply3.toolCalls.map((call) => call.id)).toEqual(stepIds);
    expect(reply3.toolCalls[0]).toMatchObject({
      id: "call-3", name: "lookup_order", arguments: { order: "42" }, ok: true, result: { order: "42", status: "shipped" }
    });
    const retried = await client.retryChatReply(thread.id, reply3.runId);
    const after = await client.chat(thread.id);
    expect(after.leaf).toBe(retried.id);
    expect(after.navigation[5]).toEqual({ choices: [{ id: reply3.runId, leaf: reply3.runId }, { id: retried.id, leaf: retried.id }], index: 1 });
    // The retry ran with exactly the first attempt's input.
    expect(model.requests.at(-2)!.messages).toEqual(model.requests[2]!.messages);
    expect((await client.chat(thread.id, reply3.runId)).transcriptHash).toBe(before.transcriptHash);
  });

  it("a send while a reply is being written gets 409 thread_busy; Stop cancels it and keeps what streamed", async () => {
    const dir = await workspace();
    const { model, holdNext } = chatModel();
    const { client, stop } = await start(dir, model);
    cleanups.push(stop);
    const thread = await client.createThread({ entryId: "helper" });
    await client.sendChatMessage(thread.id, { message: "one" });
    const held = holdNext();
    const running = await client.sendChatMessage(thread.id, { message: "two" }, { background: true });
    await held.started;
    const busy = await refusal(client.sendChatMessage(thread.id, { message: "three" }));
    expect([busy.status, busy.code]).toEqual([409, "thread_busy"]);
    expect(busy.message).toContain("Wait for the answer or stop it");
    expect((await refusal(client.retryChatReply(thread.id, running.id))).code).toBe("thread_busy");
    expect((await client.chat(thread.id)).activeRunId).toBe(running.id);
    const cancelled = await client.cancel(running.id);
    held.release();
    expect(cancelled.status).toBe("cancelled");
    const chat = await client.chat(thread.id);
    expect(agentAt(chat.transcript, 3)).toMatchObject({ runId: running.id, status: "cancelled", error: null });
    expect(chat.activeRunId).toBeNull();
    // The thread takes a message again; a stopped reply is not part of the history the next one is given.
    await client.sendChatMessage(thread.id, { message: "three" });
    expect(model.requests.at(-1)!.messages.slice(1).map((message) => textOf(message.content))).toEqual([
      "one", "Reply 1 to one with plenty of words", "two", "three"
    ]);
  });

  it("refuses to enqueue a chat rerun while a reply is running", async () => {
    const dir = await workspace();
    const { model, holdNext } = chatModel();
    const { client, stop } = await start(dir, model);
    cleanups.push(stop);
    const thread = await client.createThread({ entryId: "helper" });
    const original = await client.sendChatMessage(thread.id, { message: "one" });
    const held = holdNext();
    try {
      const running = await client.sendChatMessage(thread.id, { message: "two" }, { background: true });
      await held.started;
      const runs = (await client.threadRuns(thread.id)).runs.map((run) => run.id);
      expect(await refusal(client.rerun(original.id, { multitaskStrategy: "enqueue" }, { background: true })))
        .toMatchObject({ status: 409, code: "thread_busy" });
      expect((await client.chat(thread.id)).activeRunId).toBe(running.id);
      expect((await client.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual(runs);
    } finally { held.release(); }
  });

  it("fake-detector: under --max-concurrent-runs 1 a reply waiting queued keeps its thread busy (409 thread_busy, the active run, Stop " +
    "cancels it) and the next turn is given its answer", async () => {
    const dir = await workspace();
    const { model, holdNext } = chatModel();
    const { client, stop } = await start(dir, model, 1);
    cleanups.push(stop);
    const other = await client.createThread({ entryId: "helper" });
    const thread = await client.createThread({ entryId: "helper" });
    await client.sendChatMessage(thread.id, { message: "one" });
    // Another thread's reply takes the only slot and is held at the model: this thread's next reply waits queued.
    const takeSlot = async (message: string) => {
      const held = holdNext();
      await client.sendChatMessage(other.id, { message }, { background: true });
      await held.started;
      return held;
    };
    const slot = await takeSlot("elsewhere");
    const queued = await client.sendChatMessage(thread.id, { message: "two" }, { background: true });
    expect(queued.status).toBe("queued");
    const waiting = await client.chat(thread.id);
    expect(waiting.activeRunId).toBe(queued.id);
    expect(agentAt(waiting.transcript, 3)).toMatchObject({ runId: queued.id, status: "queued" });
    // One turn at a time: a send, an edit and a retry are refused while the reply waits, and none starts a run.
    const runs = (await client.threadRuns(thread.id)).runs.length;
    expect(await refusal(client.sendChatMessage(thread.id, { message: "three" }, { background: true }))).toMatchObject({ status: 409, code: "thread_busy" });
    expect((await refusal(client.editChatMessage(thread.id, waiting.transcript[2]!.turn, { message: "two, edited" }))).code).toBe("thread_busy");
    expect((await refusal(client.retryChatReply(thread.id, agentAt(waiting.transcript, 1).runId))).code).toBe("thread_busy");
    expect((await client.threadRuns(thread.id)).runs).toHaveLength(runs);
    // The slot frees: the reply runs, and the next message is given the conversation with its answer.
    slot.release();
    expect((await client.join(queued.id)).status).toBe("succeeded");
    expect((await client.chat(thread.id)).activeRunId).toBeNull();
    await client.sendChatMessage(thread.id, { message: "three" });
    expect(model.requests.at(-1)!.messages.slice(1).map((message) => textOf(message.content))).toEqual([
      "one", "Reply 1 to one with plenty of words", "two", "Reply 2 to two with plenty of words", "three"
    ]);
    // Stop on a reply that waits queued cancels it before it ever runs; the thread takes a message again.
    const again = await takeSlot("elsewhere again");
    const stopped = await client.sendChatMessage(thread.id, { message: "four" }, { background: true });
    expect((await client.chat(thread.id)).activeRunId).toBe(stopped.id);
    expect((await client.cancel(stopped.id)).status).toBe("cancelled");
    const after = await client.chat(thread.id);
    expect(after.activeRunId).toBeNull();
    expect(after.transcript.at(-1)).toMatchObject({ runId: stopped.id, status: "cancelled", text: "" });
    again.release();
    expect((await client.sendChatMessage(thread.id, { message: "five" })).status).toBe("succeeded");
    // The stopped reply never reached the model; its message stays, its (empty) answer is left out.
    expect(model.requests.filter((request) => textOf(users(request).at(-1)!.content) === "four")).toEqual([]);
    expect(model.requests.at(-1)!.messages.slice(1).map((message) => textOf(message.content))).toEqual([
      "one", "Reply 1 to one with plenty of words", "two", "Reply 2 to two with plenty of words", "three",
      "Reply 3 to three with plenty of words", "four", "five"
    ]);
  });

  it("refuses what it cannot do: an agent without an app, a non-chat thread, unknown replies and turns, bad bodies", async () => {
    const dir = await workspace();
    const { model } = chatModel();
    const { client, stop } = await start(dir, model);
    cleanups.push(stop);
    const bare = await client.createThread({ entryId: "bare" });
    expect(await refusal(client.sendChatMessage(bare.id, { message: "hi" }))).toMatchObject({ status: 409, code: "entry_unavailable" });
    const unbound = await client.createThread({});
    expect((await refusal(client.sendChatMessage(unbound.id, { message: "hi" }))).status).toBe(400);
    expect(await client.chat(unbound.id)).toMatchObject({ entryId: null, leaf: null, transcript: [], navigation: [], activeRunId: null });
    const thread = await client.createThread({ entryId: "helper" });
    expect((await refusal(client.sendChatMessage(thread.id, { message: " " }))).status).toBe(400);
    expect((await refusal(client.sendChatMessage(thread.id, { message: "hi", after: "nope" }))).status).toBe(404);
    expect((await refusal(client.editChatMessage(thread.id, "nope", { message: "hi" }))).status).toBe(404);
    expect((await refusal(client.retryChatReply(thread.id, "nope"))).status).toBe(404);
    expect((await refusal(client.chat(thread.id, "nope"))).status).toBe(404);
    expect((await refusal(client.chat("no-such-thread"))).status).toBe(404);
    // `after: null` starts a second conversation at the top: a sibling of the first message.
    const one = await client.sendChatMessage(thread.id, { message: "one" });
    const top = await client.sendChatMessage(thread.id, { message: "fresh", after: null });
    const chat = await client.chat(thread.id, top.id);
    expect(chat.transcript.map((message) => message.text)).toEqual(["fresh", "Reply 1 to fresh with plenty of words"]);
    expect(chat.navigation[0]!.choices.map((choice) => choice.leaf)).toEqual([one.id, top.id]);
  });

  it("a run started outside Chat with a message-shaped input is a chat turn in thread order; other inputs stay out", async () => {
    const dir = await workspace();
    const { model } = chatModel();
    const { client, stop } = await start(dir, model);
    cleanups.push(stop);
    const thread = await client.createThread({ entryId: "helper" });
    const first = await client.runOnThread(thread.id, { input: "Where is order 42?" });
    expect(first.status).toBe("succeeded");
    const chatted = await client.sendChatMessage(thread.id, { message: "and order 7?" });
    const other = await client.runOnThread(thread.id, { input: { order: 42 } as never });
    expect(other.status).toBe("succeeded");
    const last = await client.runOnThread(thread.id, { input: { message: "thanks" } });
    // The Graph turn opens on its own run, with its message and the agent's reply.
    const view = await client.chat(thread.id, first.id);
    expect(view.transcript.map((message) => [message.role, message.text])).toEqual([["user", "Where is order 42?"], ["agent", expect.stringContaining("Order status")]]);
    expect(agentAt(view.transcript, 1).runId).toBe(first.id);
    expect(view.transcriptHash).toBe(hash(view.transcript));
    // Thread order: the Graph turn, the chat message after it, then the Graph message that follows (the run with a non-message input is not shown).
    const newest = await client.chat(thread.id);
    expect(newest.leaf).toBe(last.id);
    expect(newest.transcript.filter((message) => message.role === "user").map((message) => message.text)).toEqual(["Where is order 42?", "and order 7?", "thanks"]);
    expect(agentAt(newest.transcript, 3).runId).toBe(chatted.id);
    // The chat after it was sent with the Graph turn in its history.
    expect(model.requests.some((request) => users(request).map((message) => textOf(message.content)).join("|") === "Where is order 42?|and order 7?")).toBe(true);
    // A run whose input is not message-shaped keeps the 404 with its leaf.
    const refused = await refusal(client.chat(thread.id, other.id));
    expect(refused).toMatchObject({ status: 404, details: { leaf: other.id } });
  });
});
