// The chat writes (send, edit, retry) are waiting run starts: with `Prefer: respond-early` they answer their response head
// as soon as the reply's run exists (`Location` and `Content-Location` name it, `Studio-Thread-Id` its thread) and the body
// when it stops; without the opt-in they answer once, when the reply is done, with the body's length. An agent entry on a
// function model (deterministic) whose reply the test holds open; no external provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, withStudioToken, type StudioChatAgentMessage } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadChatAgentEntry } from "./agent-kind.js";

const EARLY = { prefer: "respond-early" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function holder() {
  let open = () => undefined as void;
  let gate: Promise<void> | undefined;
  return {
    wait: () => gate ?? Promise.resolve(),
    hold: () => { gate = new Promise<void>((resolve) => { open = resolve; }); },
    release: () => { open(); gate = undefined; }
  };
}

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-chat-early-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const held = holder();
  const model = functionModel({ id: "chat-early-function-deterministic", stream: true, respond: async () => { await held.wait(); return "A reply."; } });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "helper", kind: "agent", label: "helper", source: { module: "./helper.ts", export: "helper" },
    body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" })
  };
  const project: StudioProject = { name: "chat-early", root: dir, source: "manifest", secretValues: [], entries: [entry] };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { held.release(); await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${server.url}${route}`, withStudioToken(server.token, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  }));
  return { client, post, held };
}

async function headWithin(response: Promise<Response>, ms = 1_500): Promise<Response | "waiting"> {
  return Promise.race([response, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), ms))]);
}

/** A thread with one finished turn, so an edit and a retry have something to name. */
async function threadWithATurn() {
  const h = await start();
  const thread = await h.client.createThread({ entryId: "helper" });
  await h.client.sendChatMessage(thread.id, { message: "first" });
  const chat = await h.client.chat(thread.id);
  const reply = chat.transcript[1] as StudioChatAgentMessage;
  return { ...h, thread, turnId: chat.transcript[0]!.turn, replyRunId: reply.runId };
}

type Write = { name: string; route: (t: Awaited<ReturnType<typeof threadWithATurn>>) => string; body: unknown };
const WRITES: Write[] = [
  { name: "send", route: (t) => `/studio/v1/threads/${t.thread.id}/chat/messages`, body: { message: "second" } },
  { name: "edit", route: (t) => `/studio/v1/threads/${t.thread.id}/chat/turns/${encodeURIComponent(t.turnId)}/edit`, body: { message: "first, edited" } },
  { name: "retry", route: (t) => `/studio/v1/threads/${t.thread.id}/chat/replies/${encodeURIComponent(t.replyRunId)}/retry`, body: {} }
];

describe("the chat writes with Prefer: respond-early", () => {
  for (const write of WRITES) {
    it(`${write.name} answers its head while the reply is held, naming the run and the thread, then the run as it ended`, async () => {
      const t = await threadWithATurn();
      t.held.hold();
      const head = await headWithin(t.post(write.route(t), write.body, EARLY));
      expect(head).not.toBe("waiting");
      const response = head as Response;
      expect(response.status).toBe(200);
      const location = response.headers.get("content-location");
      expect(location).toMatch(/^\/studio\/v1\/runs\/[^/]+$/);
      expect(response.headers.get("location")).toBe(location);
      expect(response.headers.get("studio-thread-id")).toBe(t.thread.id);
      t.held.release();
      expect(await response.json()).toMatchObject({ id: decodeURIComponent(location!.slice("/studio/v1/runs/".length)), threadId: t.thread.id, status: "succeeded" });
    }, 30_000);
  }
});

describe("the chat writes without the opt-in keep the old contract", () => {
  for (const write of WRITES) {
    it(`${write.name} answers once, when the reply is done: no early head, the body has its length`, async () => {
      const t = await threadWithATurn();
      t.held.hold();
      const pending = t.post(write.route(t), write.body);
      expect(await headWithin(pending, 750)).toBe("waiting");
      t.held.release();
      const response = await pending;
      expect(response.status).toBe(200);
      expect(response.headers.has("content-location")).toBe(false);
      expect(response.headers.has("studio-thread-id")).toBe(false);
      const text = await response.text();
      expect(Number(response.headers.get("content-length"))).toBe(Buffer.byteLength(text));
      expect(JSON.parse(text)).toMatchObject({ threadId: t.thread.id, status: "succeeded" });
    }, 30_000);
  }
});
