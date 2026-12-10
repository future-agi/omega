import { afterEach, expect, it } from "vitest";
import { InMemoryAskAgentHandleStore, type AskAgentHandleRecord } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";
import { startFrontServer } from "./front-server.js";
import { studioMount } from "./mounts/studio.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const runtimeIdentity = { sessionId: "fixture-session", userId: "fixture-user", workspaceId: "fixture-workspace" };
const otherRuntimeIdentity = { sessionId: "other-session", userId: "other-user", workspaceId: "other-workspace" };
const send = { entry: "concierge", input: "Start a fixture ask.", ...runtimeIdentity };

async function server() {
  const scopes: AskAgentHandleRecord["scope"][] = [];
  const store = new class extends InMemoryAskAgentHandleStore {
    override async put(record: AskAgentHandleRecord): Promise<void> {
      scopes.push(record.scope);
      return super.put(record);
    }
  }();
  let askId = "";
  const outcomes: unknown[] = [];
  const fixture = await serveAsk({
    peers: [{ id: "peer" }], askAgents: { handles: store } as never,
    script: {
      peer: "Fixture answer.",
      concierge: (request) => {
        const sending = request.messages.filter((message) => message.role === "user").at(-1)?.content === send.input;
        const last = toolTurns(request).at(-1);
        if (last === undefined) return sending ? askCall({ agent: "peer", request: "Answer the fixture.", wait: "handle" }) : collectCall(askId);
        const outcome = parsed(last);
        if (sending) askId = String(outcome.askId);
        else outcomes.push(outcome);
        return "Finished the fixture turn.";
      }
    }
  });
  cleanups.push(fixture.close);
  return { ...fixture, scopes, outcomes };
}

async function front(s: Awaited<ReturnType<typeof server>>) {
  const token = "scripted-ask-scope-front";
  const instance = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token), upstream: s.upstream,
    origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    authenticate: ({ headers }) => typeof headers["x-fixture-user"] === "string" ? { kind: "user", id: headers["x-fixture-user"] } : null,
    threadExists: (id) => s.devStore.threads.get(id) !== undefined, mounts: [studioMount], env: {}
  });
  cleanups.push(() => instance.close(100));
  return (user: string) => new StudioClient({
    baseUrl: `http://127.0.0.1:${instance.port}`, token,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-fixture-user", user);
      headers.set("x-omega-ask-principal", "0".repeat(64));
      return fetch(input, { ...init, headers });
    }
  });
}

it("partitions the store's server keys by recorded thread and authenticated actor", async () => {
  const s = await server();
  const clientFor = await front(s);
  const a = clientFor("fixture-a"), b = clientFor("fixture-b");
  const first = await a.createThread({ entryId: "concierge" });
  const second = await a.createThread({ entryId: "concierge" });
  for (const [client, thread] of [[a, first], [a, second], [b, first]] as const) {
    expect((await client.runOnThread(thread.id, send)).status).toBe("succeeded");
  }
  expect(s.scopes).toHaveLength(3);
  expect(s.scopes[0]?.sessionId).not.toEqual(s.scopes[1]?.sessionId);
  expect(s.scopes[0]?.sessionId).toEqual(s.scopes[2]?.sessionId);
  expect(s.scopes[0]?.userId).toEqual(s.scopes[1]?.userId);
  expect(s.scopes[0]?.userId).not.toEqual(s.scopes[2]?.userId);
  expect(s.scopes[0]?.workspaceId).not.toEqual(runtimeIdentity.workspaceId);
});

it("partitions the store's stateless keys by recorded run", async () => {
  const s = await server();
  const first = await s.client.run(send);
  const second = await s.client.run(send);
  expect(first.status).toBe("succeeded");
  expect(second.status).toBe("succeeded");
  expect(s.scopes).toHaveLength(2);
  expect(s.scopes[0]?.sessionId).toContain(first.id);
  expect(s.scopes[1]?.sessionId).toContain(second.id);
});

it("collects on a later turn of the same thread independently of run input labels", async () => {
  const s = await server();
  const thread = await s.client.createThread({ entryId: "concierge" });
  const first = await s.client.runOnThread(thread.id, send);
  expect(first.status).toBe("succeeded");
  expect((await s.client.runOnThread(thread.id, { ...send, ...otherRuntimeIdentity, input: "Collect the fixture." })).status).toBe("succeeded");
  expect(s.outcomes).toEqual([expect.objectContaining({ status: "done", answer: "Fixture answer." })]);
  expect((await s.client.getRun(first.id)).askCalls).toEqual(expect.arrayContaining([
    expect.objectContaining({ callId: "ask-1", ask: expect.objectContaining({ open: false, collectedBy: expect.objectContaining({ callId: "collect-1" }) }) })
  ]));
});

it("preserves the authenticated thread binding for a queued later turn", async () => {
  const s = await server();
  const client = (await front(s))("fixture-a");
  const thread = await client.createThread({ entryId: "concierge" });
  expect((await client.runOnThread(thread.id, send)).status).toBe("succeeded");
  const queued = await client.runOnThread(thread.id, { ...send, ...otherRuntimeIdentity, input: "Collect the fixture.", afterSeconds: 1 }, { background: true });
  expect(queued.status).toBe("queued");
  expect((await client.join(queued.id)).status).toBe("succeeded");
  expect(s.outcomes).toEqual([expect.objectContaining({ status: "done", answer: "Fixture answer." })]);
});
