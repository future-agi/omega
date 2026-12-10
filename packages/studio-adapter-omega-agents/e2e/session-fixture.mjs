import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createOmegaAgent, readOmegaAgentSession } from "@omega/agent-harness/agents";
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind, omegaAgentSessionId } from "@omega/studio-adapter-omega-agents";
import { StudioClient } from "@omega/studio-protocol/client";

const studioModule = execFileSync(process.execPath, ["--input-type=module", "-e", "process.stdout.write(import.meta.resolve('@omega/studio'))"],
  { cwd: new URL("../../studio/", import.meta.url), encoding: "utf8" });
const { startStudioServer, StudioDevStore } = await import(studioModule);
export const turn = (message, after = null, history = []) => ({ message, history, chat: { turn: message, after } });
export const answered = (message) => [{ role: "user", content: message }, { role: "assistant", content: "answer" }];
export const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
export async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("barrier timed out")), 5000); })]); }
  finally { clearTimeout(timer); }
}
// Provider entry does not drain the adapter's event queue. Match the gated model turn, not an earlier tool call.
export async function waitForModelStreamStarted(f, runId, turn) {
  let stopped = false;
  try {
    await bounded((async () => {
      while (!stopped) {
        if (f.store.events.list(runId).some(({ event }) => event.kind === "workflow.model.stream" &&
          event.nodeId === "agent" && event.turn === turn && event.modelStream?.kind === "model.stream.started")) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
    })());
  } finally { stopped = true; }
}
export async function fixture({ respond = () => "answer", defaultMultitaskStrategy } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-session-integrity-"));
  await writeFile(path.join(root, "evidence.txt"), "read-only fixture");
  let calls = 0, factories = 0, server, store, client;
  let now = Date.now();
  const create = () => createOmegaAgent({ workspaceRoot: root, durableApprovals: true,
    provider: functionModel({ id: "integrity-scripted", stream: true, respond(request) { return respond(request, ++calls); } }) });
  const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: () => { factories++; return create(); } });
  const project = { root, name: "Session integrity", source: "manifest", secretValues: [], entries: [
    { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.mjs", export: "helper" }, body: omegaAgentEntryKind.load(entry) }
  ] };
  async function open() {
    store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite"), clock: () => new Date(now) });
    server = await startStudioServer({ devStore: store, project, defaultMultitaskStrategy });
    client = new StudioClient({ baseUrl: server.url, token: server.token });
  }
  await open();
  return {
    root, project, create, get store() { return store; }, get client() { return client; },
    get calls() { return calls; }, get factories() { return factories; },
    snapshot(sessionId) { return readOmegaAgentSession(root, omegaAgentSessionId("helper", sessionId)); },
    async restart(days = 0) { await server.close(); store.close(); now += days * 86400e3; await open(); },
    async request(route, body, { method = "POST", background = false } = {}) {
      const response = await fetch(`${server.url}/studio/v1/${route}`, {
        method, headers: { "content-type": "application/json", authorization: `Bearer ${server.token}`,
          ...(background ? { prefer: "respond-async" } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return { status: response.status, body: await response.json() };
    },
    async close() { await server.close(); store.close(); await rm(root, { recursive: true, force: true }); }
  };
}
export async function twoTurns(f) {
  const thread = await f.client.createThread({ entryId: "helper" });
  const first = await f.client.sendChatMessage(thread.id, { message: "first" });
  const second = await f.client.sendChatMessage(thread.id, { message: "second" });
  assert.equal(first.status, "succeeded"); assert.equal(second.status, "succeeded");
  return { thread, first, second };
}
export async function evidence(f, sessionId) {
  const rows = f.store.index.list();
  return { rows, events: rows.map((r) => f.store.events.list(r.id)), calls: f.calls,
    snapshot: await f.snapshot(sessionId), threads: await f.client.listThreads() };
}
export function conflict(result, pattern) {
  assert.equal(result.status, 409, JSON.stringify(result));
  if (pattern !== undefined) assert.match(JSON.stringify(result.body), pattern);
}
