import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOmegaAgent, readOmegaAgentSession } from "@omega/agent-harness/agents";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { omegaAgentEntry, omegaAgentEntryKind, omegaAgentSessionId } from "@omega/studio-adapter-omega-agents";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(options: { gate?: Promise<void>; down?: () => boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-agent-erase-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: () => {
    if (options.down?.() === true) throw new Error("the agent is down");
    return createOmegaAgent({ workspaceRoot: root, provider: scriptedModel({ stream: true,
      turns: [options.gate === undefined ? "A real harness reply." : async () => { await options.gate; return "A real harness reply."; }] }) });
  } });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "Agents", source: "manifest", secretValues: [], entries: [
    { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.ts", export: "helper" }, body: omegaAgentEntryKind.load(entry) }
  ] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { root, server, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

it("deleting an Omega Agents thread with eraseTranscript erases its saved harness transcript", async () => {
  const { root, client } = await serve();
  const thread = await client.createThread({ entryId: "helper" });
  await client.sendChatMessage(thread.id, { message: "hello" });
  expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", thread.id))).toBeDefined();
  const deleted = await (client as unknown as { deleteThread(id: string, o: { eraseTranscript: boolean }): Promise<Record<string, unknown>> })
    .deleteThread(thread.id, { eraseTranscript: true });
  expect(deleted.transcriptsErased).toBe(1);
  expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", thread.id))).toBeUndefined();
  await expect(client.getThread(thread.id)).rejects.toMatchObject({ status: 404 });
});

it("an eraseTranscript value other than true is refused with 400 and nothing is deleted", async () => {
  const { server, client } = await serve();
  const thread = await client.createThread({ entryId: "helper" });
  const response = await fetch(`${server.url}/studio/v1/threads/${thread.id}?eraseTranscript=yes`, {
    method: "DELETE", headers: { authorization: `Bearer ${server.token}` }
  });
  expect(response.status).toBe(400);
  await expect(client.getThread(thread.id)).resolves.toBeDefined();
});

const del = (server: { url: string; token: string }, id: string, query = "?eraseTranscript=true", headers: Record<string, string> = {}) =>
  fetch(`${server.url}/studio/v1/threads/${id}${query}`, { method: "DELETE", headers: { authorization: `Bearer ${server.token}`, ...headers } });

it("a plain DELETE keeps the transcript", async () => {
  const { root, server, client } = await serve();
  const thread = await client.createThread({ entryId: "helper" });
  await client.sendChatMessage(thread.id, { message: "hello" });
  const response = await del(server, thread.id, "");
  expect(response.status).toBe(200);
  expect(Object.hasOwn(await response.json() as object, "transcriptsErased")).toBe(false);
  expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", thread.id))).toBeDefined();
});

it("a thread with a run executing or waiting is refused with 409 and the transcript stays", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { root, server, client } = await serve({ gate });
  const thread = await client.createThread({ entryId: "helper" });
  const sending = client.sendChatMessage(thread.id, { message: "hello" }).catch(() => undefined);
  try {
    await expect.poll(async () => (await client.getThread(thread.id)).runs.length).toBeGreaterThan(0);
    const response = await del(server, thread.id);
    expect(response.status).toBe(409);
    expect(Object.hasOwn(await response.json() as object, "transcriptsErased")).toBe(false);
    await expect(client.getThread(thread.id)).resolves.toBeDefined();
  } finally { release(); await sending; }
  expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", thread.id))).toBeDefined();
});

it("a purge that throws answers 409, reports no transcriptsErased and keeps the thread", async () => {
  let down = false;
  const { root, server, client } = await serve({ down: () => down });
  const thread = await client.createThread({ entryId: "helper" });
  await client.sendChatMessage(thread.id, { message: "hello" });
  down = true;
  const response = await del(server, thread.id);
  const body = await response.json() as Record<string, unknown>;
  expect(response.status).toBe(409);
  expect(Object.hasOwn(body, "transcriptsErased")).toBe(false);
  down = false;
  await expect(client.getThread(thread.id)).resolves.toBeDefined();
  expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", thread.id))).toBeDefined();
});

it("eraseTranscript with automatic cleanup (terminalOnly) is refused with 400", async () => {
  const { root, server, client } = await serve();
  const thread = await client.createThread({ entryId: "helper" });
  await client.sendChatMessage(thread.id, { message: "hello" });
  const response = await del(server, thread.id, "?eraseTranscript=true", { "x-omega-cron-cleanup": "terminal" });
  expect(response.status).toBe(400);
  await expect(client.getThread(thread.id)).resolves.toBeDefined();
  expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", thread.id))).toBeDefined();
});

it("erasing a thread's transcript revokes the public share links of its runs at once", async () => {
  const { server, client } = await serve();
  const thread = await client.createThread({ entryId: "helper" });
  await client.sendChatMessage(thread.id, { message: "hello" });
  const [run] = (await client.getThread(thread.id)).runs;
  const auth = { authorization: `Bearer ${server.token}`, "content-type": "application/json" };
  const created = await fetch(`${server.url}/studio/v1/runs/${run!.id}/share`, { method: "POST", headers: auth, body: "{}" });
  expect(created.status).toBe(201);
  const { share } = await created.json() as { share: { token: string } };
  const read = () => fetch(`${server.url}/studio/v1/shared/${share.token}`);
  expect((await read()).status).toBe(200);
  expect((await del(server, thread.id)).status).toBe(200);
  expect((await read()).status).toBe(404);
});
