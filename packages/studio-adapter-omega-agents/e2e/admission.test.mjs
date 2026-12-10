import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { createOmegaAgent, readOmegaAgentSession } from "@omega/agent-harness/agents";
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind, omegaAgentSessionId } from "@omega/studio-adapter-omega-agents";
import { StudioClient } from "@omega/studio-protocol/client";

// Resolve the server's public built export from its own package, avoiding an adapter -> server dependency cycle.
const studioModule = execFileSync(process.execPath, ["--input-type=module", "-e", "process.stdout.write(import.meta.resolve('@omega/studio'))"],
  { cwd: new URL("../../studio/", import.meta.url), encoding: "utf8" });
const { startStudioServer, StudioDevStore } = await import(studioModule);

// Built packages and real HTTP/SQLite/public handles, never a mocked adapter or transcript.
async function fixture({ compaction, failFirst = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-admission-"));
  const requests = [];
  let summaries = 0, failures = 0;
  const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: () => createOmegaAgent({
    workspaceRoot: root,
    ...(compaction === undefined ? {} : { context: { compaction } }),
    provider: functionModel({ id: "admission-scripted", stream: true, respond(request) {
      requests.push(structuredClone(request));
      if (failFirst && failures === 0) { failures++; throw new Error("scripted transient failure"); }
      if (request.metadata?.purpose === "omega-agents-compaction") {
        summaries++;
        return "SUMMARY: earlier colour discussion. " + "Relevant details retained. ".repeat(10);
      }
      return "Evidence-backed answer. " + "The palette discussion continues. ".repeat(10);
    } })
  }) });
  let store, server, client;
  async function open() {
    store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    server = await startStudioServer({ devStore: store, project: { root, name: "Admission", source: "manifest", secretValues: [], entries: [
      { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.mjs", export: "helper" }, body: omegaAgentEntryKind.load(entry) }
    ] } });
    client = new StudioClient({ baseUrl: server.url, token: server.token });
  }
  await open();
  return {
    root, requests, get summaries() { return summaries; }, get client() { return client; }, get store() { return store; },
    async restart() { await server.close(); store.close(); await open(); },
    async rawRun(threadId, input) {
      const response = await fetch(`${server.url}/studio/v1/threads/${threadId}/runs`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` }, body: JSON.stringify({ input })
      });
      return { status: response.status, body: await response.json() };
    },
    async close() { await server.close(); store.close(); await rm(root, { recursive: true, force: true }); }
  };
}

function historyOf(chat) {
  return chat.transcript.flatMap((m) => m.role === "user" ? [{ role: "user", content: m.text }]
    : m.status === "succeeded" ? [{ role: "assistant", content: m.text }] : []);
}

for (const compact of [false, true]) test(compact ? "Chat continues beyond compaction and server restart" : "seven-turn no-compaction control", async () => {
  const f = await fixture(compact ? { compaction: { atMessages: 8, keepRecentMessages: 2 } } : {});
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    for (let i = 0; i < 7; i++) {
      const run = await f.client.sendChatMessage(thread.id, { message: `colour question ${i}` });
      assert.equal(run.status, "succeeded", `turn ${i + 1}`);
      if (i === 4) await f.restart();
    }
    assert.equal((await f.client.chat(thread.id)).transcript.filter((m) => m.role === "user").length, 7);
    if (compact) assert.ok(f.summaries > 0, "real harness summarization ran");
    else assert.equal(f.summaries, 0);
  } finally { await f.close(); }
});

test("a failed provider turn stays failed and is never replayed by the next new message", async () => {
  const f = await fixture({ failFirst: true });
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    const failed = await f.client.sendChatMessage(thread.id, { message: "failed user message" });
    assert.equal(failed.status, "failed");
    assert.equal((await readOmegaAgentSession(f.root, omegaAgentSessionId("helper", thread.id))).transcript.length, 0);
    await f.restart();
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "new user message" })).status, "succeeded");
    const chat = await f.client.chat(thread.id);
    assert.deepEqual(chat.transcript.filter((m) => m.role === "agent").map((m) => m.status), ["failed", "succeeded"]);
    assert.match(chat.transcript.find((m) => m.role === "agent").error, /scripted transient failure/);
    assert.equal(f.requests.length, 2, "failed task was not silently retried");
    assert.ok(!JSON.stringify(f.requests[1].messages).includes("failed user message"));
    assert.ok(JSON.stringify(f.requests[1].messages).includes("new user message"));
  } finally { await f.close(); }
});

test("persisted admission positions match independent public snapshots, including failed turns", async () => {
  const f = await fixture({ failFirst: true, compaction: { atMessages: 8, keepRecentMessages: 2 } });
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    const sessionId = omegaAgentSessionId("helper", thread.id);
    const positions = new Map();
    for (let i = 0; i < 8; i++) {
      const before = await readOmegaAgentSession(f.root, sessionId);
      const run = await f.client.sendChatMessage(thread.id, { message: `position ${i}` });
      assert.equal(run.status, i === 0 ? "failed" : "succeeded");
      positions.set(run.id, before?.revision ?? 0);
    }
    await f.restart();
    const rows = f.store.index.list().filter((r) => r.input.sessionId === thread.id);
    assert.equal(rows.length, 8);
    for (const row of rows) {
      const event = f.store.events.list(row.id).find((e) => e.event.kind === "workflow.started");
      assert.equal(event.event.metadata.omegaAgentSessionId, sessionId);
      assert.deepEqual(event.event.metadata.omegaAgentAdmission, {
        turn: row.input.input.chat.turn, after: row.input.input.chat.after, sessionRevision: positions.get(row.id)
      });
    }
    assert.ok(f.summaries > 0);
  } finally { await f.close(); }
});

test("raw HTTP refuses rewritten, reordered, replayed and stale-tail Chat histories", async () => {
  const f = await fixture();
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    const first = await f.client.sendChatMessage(thread.id, { message: "first" });
    const second = await f.client.sendChatMessage(thread.id, { message: "second" });
    const chat = await f.client.chat(thread.id), history = historyOf(chat);
    const count = f.requests.length;
    const bad = [
      { history: [{ role: "user", content: "rewritten" }, ...history.slice(1)], after: second.id, turn: "rewrite" },
      { history: [...history].reverse(), after: second.id, turn: "reorder" },
      { history, after: first.id, turn: "stale" },
      { history, after: second.id, turn: chat.transcript[0].turn },
      { history: history.map((m) => m.role === "assistant" ? { ...m, content: "forged answer" } : m), after: second.id, turn: "assistant-rewrite" }
    ];
    for (const item of bad) {
      const response = await f.rawRun(thread.id, { message: "not admitted", history: item.history, chat: { after: item.after, turn: item.turn } });
      assert.equal(response.status, 409, JSON.stringify(response.body));
      assert.ok(JSON.stringify(response.body).includes("invalid_run"), JSON.stringify(response.body));
    }
    assert.equal(f.requests.length, count, "refusals must precede provider calls");
    assert.equal((await f.client.chat(thread.id)).transcriptHash, chat.transcriptHash);
    await assert.rejects(f.client.sendChatMessage(thread.id, { message: "branch", after: first.id }), { status: 409, code: "invalid_run" });
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "valid tail", after: second.id })).status, "succeeded");
  } finally { await f.close(); }
});
