import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { createOmegaAgent, readOmegaAgentSession } from "@omega/agent-harness/agents";
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind, omegaAgentSessionId } from "@omega/studio-adapter-omega-agents";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { waitForModelStreamStarted } from "./session-fixture.mjs";

const studioModule = execFileSync(process.execPath, ["--input-type=module", "-e", "process.stdout.write(import.meta.resolve('@omega/studio'))"],
  { cwd: new URL("../../studio/", import.meta.url), encoding: "utf8" });
const { startStudioServer, StudioDevStore } = await import(studioModule);

const turn = (message, after = null, history = []) => ({ message, history, chat: { turn: message, after } });
const answered = (message) => [{ role: "user", content: message }, { role: "assistant", content: "answer" }];
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("HTTP/factory barrier timed out")), 5000); })]); }
  finally { clearTimeout(timer); }
}

async function fixture(beforeCreate = async () => {}, respond = () => "answer", agentOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-admission-lifecycle-"));
  let calls = 0, factories = 0, server, store, client;
  const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: async () => {
    await beforeCreate(++factories);
    return createOmegaAgent({ workspaceRoot: root, ...agentOptions, provider: functionModel({ id: "lifecycle-scripted", stream: true,
      respond(request) { return respond(request, ++calls); } }) });
  } });
  const project = { root, name: "Admission lifecycle", source: "manifest", secretValues: [], entries: [
    { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.mjs", export: "helper" }, body: omegaAgentEntryKind.load(entry) }
  ] };
  async function open() {
    store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    server = await startStudioServer({ devStore: store, project });
    client = new StudioClient({ baseUrl: server.url, token: server.token });
  }
  await open();
  return {
    root, get store() { return store; }, get client() { return client; }, get calls() { return calls; }, get factories() { return factories; },
    async restart() { await server.close(); store.close(); await open(); },
    async raw(input, { threadId, sessionId = "shared", afterSeconds, multitaskStrategy, background = false, idempotencyKey } = {}) {
      const response = await fetch(`${server.url}/studio/v1/${threadId === undefined ? "runs" : `threads/${threadId}/runs`}`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${server.token}`,
          ...(afterSeconds === undefined && !background ? {} : { prefer: "respond-async" }),
          ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }) },
        body: JSON.stringify({ entry: "helper", ...(sessionId === null ? {} : { sessionId }), input,
          ...(afterSeconds === undefined ? {} : { afterSeconds }), ...(multitaskStrategy === undefined ? {} : { multitaskStrategy }) })
      });
      return { status: response.status, body: await response.json() };
    },
    async close() { await server.close(); store.close(); await rm(root, { recursive: true, force: true }); }
  };
}

test("copy refuses an Omega Agents thread before saving any copied history", async () => {
  const f = await fixture();
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    for (const message of ["first", "second"]) assert.equal((await f.client.sendChatMessage(thread.id, { message })).status, "succeeded");
    const before = await f.client.chat(thread.id), threads = await f.client.listThreads();
    const rows = f.store.index.list();
    await assert.rejects(f.client.copyThread(thread.id), (error) => error.status === 409 && /append-only/.test(error.message));
    assert.deepEqual(await f.client.listThreads(), threads);
    assert.deepEqual(f.store.index.list(), rows);
    assert.deepEqual(await f.client.chat(thread.id), before);
    assert.equal(f.calls, 2); assert.equal(f.factories, 2);
    await f.restart();
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "third" })).status, "succeeded");
  } finally { await f.close(); }
});

for (const action of ["multitask-explicit", "multitask-default", "cancel-running", "cancel-waiting"]) test(`rollback refuses ${action} without removing or cancelling an admitted turn`, async () => {
  const entered = deferred(), release = deferred();
  const waiting = action === "cancel-waiting";
  const f = await fixture(undefined, async (request, ordinal) => {
    if (ordinal !== 3) return "answer";
    if (waiting) return { toolCalls: [{ id: "guarded-write", name: "file_write", arguments: { path: "out/refused.txt", content: "unchanged" } }] };
    entered.resolve();
    // Old rollback must reach the red assertion, not hang on an uncooperative provider.
    request.signal?.addEventListener("abort", () => release.resolve(), { once: true });
    await release.promise;
    return "answer";
  }, { durableApprovals: true });
  let pending;
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    await f.client.sendChatMessage(thread.id, { message: "first" });
    const second = await f.client.sendChatMessage(thread.id, { message: "second" });
    pending = f.raw(turn("third", second.id, [...answered("first"), ...answered("second")]),
      { threadId: thread.id, sessionId: thread.id, background: true });
    if (!waiting) await bounded(entered.promise);
    const third = await bounded(pending);
    assert.equal(third.status, 202);
    if (waiting) assert.equal((await f.client.join(third.body.id)).status, "waiting");
    await waitForModelStreamStarted(f, third.body.id, 0);
    const row = f.store.index.get(third.body.id);
    assert.equal(row.status, waiting ? "waiting" : "running");
    const events = f.store.events.list(row.id);
    assert.ok(events.some((item) => item.event.kind === "workflow.started"));
    const before = await f.client.chat(thread.id);
    const snapshot = await readOmegaAgentSession(f.root, omegaAgentSessionId("helper", thread.id));
    const rows = f.store.index.list();
    if (action.startsWith("multitask")) {
      const result = await bounded(f.raw(turn("rogue"), { threadId: thread.id,
        sessionId: action === "multitask-explicit" ? thread.id : null, multitaskStrategy: "rollback", idempotencyKey: "refused-rollback" }));
      assert.equal(result.status, 409, JSON.stringify(result));
      assert.match(JSON.stringify(result.body), /append-only/);
      assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_idempotency").get().n, 0);
    } else {
      await assert.rejects(bounded(f.client.cancel(row.id, "rollback")), (error) => error.status === 409 && /append-only/.test(error.message));
    }
    assert.deepEqual(f.store.index.get(row.id), row);
    assert.deepEqual(f.store.index.list(), rows);
    assert.deepEqual(f.store.events.list(row.id), events);
    assert.deepEqual(await f.client.chat(thread.id), before);
    assert.deepEqual(await readOmegaAgentSession(f.root, omegaAgentSessionId("helper", thread.id)), snapshot);
    assert.equal(f.calls, 3); assert.equal(f.factories, 3);
    // Running turns support interrupt; waiting approvals must use Reject. Neither removes the admission.
    const terminalStatus = waiting ? "succeeded" : "cancelled";
    if (waiting) {
      const { interrupts } = await bounded(listInterrupts(f.client, { runId: row.id }));
      assert.equal(interrupts.length, 1);
      assert.equal(interrupts[0].kind, "approval");
      assert.equal(interrupts[0].status, "pending");
      await assert.rejects(bounded(f.client.cancel(row.id)), {
        status: 409, code: "run_not_cancellable",
        message: "This Omega Agents run is waiting for approval. Reject the request in the DECISION panel instead of cancelling to keep the conversation usable."
      });
      assert.deepEqual(f.store.index.get(row.id), row);
      assert.deepEqual(f.store.index.list(), rows);
      assert.deepEqual(f.store.events.list(row.id), events);
      assert.deepEqual(await f.client.chat(thread.id), before);
      assert.deepEqual(await readOmegaAgentSession(f.root, omegaAgentSessionId("helper", thread.id)), snapshot);
      assert.deepEqual((await listInterrupts(f.client, { runId: row.id })).interrupts, interrupts);
      assert.equal(f.calls, 3); assert.equal(f.factories, 3);
      const resolved = await bounded(resolveInterrupt(f.client, interrupts[0].id, { decision: "reject", reason: "Keep the file unchanged" }));
      assert.equal(resolved.interrupt.id, interrupts[0].id);
      assert.equal(resolved.interrupt.status, "resolved");
      assert.equal(resolved.interrupt.resolution.decision, "reject");
      assert.equal((await bounded(f.client.join(row.id))).status, "succeeded");
    } else {
      const cancelled = await bounded(f.client.cancel(row.id));
      assert.equal(cancelled.status, "cancelled");
    }
    assert.equal(f.store.index.get(row.id).status, terminalStatus);
    assert.equal(f.store.index.list().length, rows.length);
    assert.ok(f.store.events.list(row.id).some((item) => item.event.kind === "workflow.started"));
    assert.ok((await f.client.chat(thread.id)).transcript.some((message) => message.text === "third"));
    await f.restart();
    assert.equal(f.store.index.get(row.id).status, terminalStatus);
    assert.ok((await f.client.chat(thread.id)).transcript.some((message) => message.text === "third"));
  } finally { release.resolve(); await pending?.catch(() => undefined); await f.close(); }
});

// Real scheduled HTTP requests must remain visible in Runs, without becoming admitted Chat turns.
test("rejected and cancelled queued branches cannot change Chat provenance, even after restart", async () => {
  const f = await fixture();
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    const first = await f.client.sendChatMessage(thread.id, { message: "first" });
    const second = await f.client.sendChatMessage(thread.id, { message: "second" });
    assert.equal(first.status, "succeeded"); assert.equal(second.status, "succeeded");
    const before = await f.client.chat(thread.id);
    const stale = await f.raw(turn("rejected branch", first.id, answered("first")), { threadId: thread.id, sessionId: thread.id, afterSeconds: 1 });
    assert.equal(stale.status, 202);
    await f.client.join(stale.body.id).catch(() => undefined);
    assert.equal(f.store.index.get(stale.body.id).status, "failed");
    assert.equal(f.store.events.count(stale.body.id), 0);
    assert.equal(f.calls, 2, "a refused scheduled request never invokes the provider");
    // Check continuation before transcript equality so the old permanent 409 is the red assertion.
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "third" })).status, "succeeded");
    assert.ok(!(await f.client.chat(thread.id)).transcript.some((m) => m.text === "rejected branch"));
    await f.restart();
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "fourth" })).status, "succeeded");
    const chat = await f.client.chat(thread.id);
    assert.deepEqual(chat.transcript.filter((m) => m.role === "user").map((m) => m.text), ["first", "second", "third", "fourth"]);
    assert.equal(f.calls, 4);
    const cancelled = await f.raw(turn("cancelled branch", first.id, answered("first")), { threadId: thread.id, sessionId: thread.id, afterSeconds: 60 });
    assert.equal(cancelled.status, 202);
    await f.client.cancel(cancelled.body.id);
    assert.equal(f.store.index.get(cancelled.body.id).status, "cancelled");
    assert.equal(f.store.events.count(cancelled.body.id), 0);
    await f.restart();
    assert.equal((await f.client.chat(thread.id)).transcriptHash, chat.transcriptHash);
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "fifth" })).status, "succeeded");
    assert.notEqual((await f.client.chat(thread.id)).transcriptHash, before.transcriptHash);
    assert.equal(f.calls, 5);
  } finally { await f.close(); }
});

test("an accepted scheduled Chat turn is admitted under its queued id", async () => {
  const f = await fixture();
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    const queued = await f.raw(turn("scheduled"), { threadId: thread.id, sessionId: thread.id, afterSeconds: 1 });
    assert.equal(queued.status, 202);
    assert.equal((await f.client.join(queued.body.id)).status, "succeeded");
    assert.ok(f.store.events.count(queued.body.id) > 0);
    await f.restart();
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "next", after: queued.body.id })).status, "succeeded");
    assert.deepEqual((await f.client.chat(thread.id)).transcript.filter((m) => m.role === "user").map((m) => m.text), ["scheduled", "next"]);
    assert.equal(f.calls, 2);
  } finally { await f.close(); }
});

for (const crossRoute of [false, true]) test(`reserve a session before async dispatch (${crossRoute ? "stateless versus thread" : "two stateless requests"})`, async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture(async (ordinal) => { if (ordinal === 1) { entered.resolve(); await release.promise; } });
  let first;
  try {
    const thread = crossRoute ? await f.client.createThread({ entryId: "helper" }) : undefined;
    first = f.raw(turn("winner"));
    await bounded(entered.promise);
    // The loser is answered while the winner's handle does not exist yet. No timing-based factory sleeps.
    const loser = await bounded(f.raw(turn("loser"), thread === undefined ? {} : { threadId: thread.id }));
    release.resolve();
    const winner = await bounded(first);
    assert.equal(loser.status, 409, JSON.stringify(loser));
    assert.ok(JSON.stringify(loser.body).includes("invalid_run"));
    assert.equal(winner.status, 200, JSON.stringify(winner));
    assert.equal(winner.body.status, "succeeded");
    assert.equal(f.factories, 1, "refusal precedes even handle creation");
    assert.equal(f.calls, 1);
    assert.equal(f.store.index.list().length, 1, "the rejected contender creates no second provenance row");
    const rows = f.store.index.list();
    const admission = f.store.events.list(rows[0].id).find((e) => e.event.kind === "workflow.started");
    assert.deepEqual(admission.event.metadata.omegaAgentAdmission, { turn: "winner", after: null, sessionRevision: 0 });
    await f.restart();
    const next = await f.raw(turn("next", winner.body.id, answered("winner")));
    assert.equal(next.status, 200, JSON.stringify(next)); assert.equal(next.body.status, "succeeded");
    assert.equal(f.calls, 2);
    const snapshot = await readOmegaAgentSession(f.root, omegaAgentSessionId("helper", "shared"));
    assert.deepEqual(snapshot.transcript.filter((m) => m.role === "user").map((m) => m.content), ["winner", "next"]);
  } finally { release.resolve(); await first?.catch(() => undefined); await f.close(); }
});

test("a pre-admission factory failure releases the reservation without inventing a turn", async () => {
  const f = await fixture(async (ordinal) => { if (ordinal === 1) throw new Error("scripted factory failure"); });
  try {
    const failed = await f.raw(turn("not admitted"));
    assert.equal(failed.status, 500);
    assert.equal(f.store.index.list().length, 0);
    const next = await f.raw(turn("actual first"));
    assert.equal(next.status, 200); assert.equal(next.body.status, "succeeded");
    assert.equal(f.calls, 1);
  } finally { await f.close(); }
});

for (const route of ["other-thread", "fresh-session", "stateless"]) test(`thread sessions reject ${route} appends without changing either conversation`, async () => {
  const f = await fixture();
  try {
    const t1 = await f.client.createThread({ entryId: "helper" });
    const t2 = await f.client.createThread({ entryId: "helper" });
    const tails = [];
    for (const thread of [t1, t2]) {
      assert.equal((await f.client.sendChatMessage(thread.id, { message: `${thread.id}-first` })).status, "succeeded");
      const second = await f.client.sendChatMessage(thread.id, { message: `${thread.id}-second` });
      assert.equal(second.status, "succeeded"); tails.push(second.id);
    }
    const before = await Promise.all([f.client.chat(t1.id), f.client.chat(t2.id)]);
    const sessions = await Promise.all([t1, t2].map((t) => readOmegaAgentSession(f.root, omegaAgentSessionId("helper", t.id))));
    const history = [...answered(`${t2.id}-first`), ...answered(`${t2.id}-second`)];
    const result = route === "fresh-session"
      ? await f.raw(turn("rogue"), { threadId: t1.id, sessionId: "fresh" })
      : await f.raw(turn("rogue", tails[1], history), {
        ...(route === "stateless" ? {} : { threadId: t1.id }), sessionId: t2.id
      });
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.match(JSON.stringify(result.body), /invalid_run/);
    assert.match(JSON.stringify(result.body), /session.*thread|thread.*session/i);
    assert.deepEqual(await Promise.all([f.client.chat(t1.id), f.client.chat(t2.id)]), before);
    for (const [i, thread] of [t1, t2].entries()) {
      const snapshot = await readOmegaAgentSession(f.root, omegaAgentSessionId("helper", thread.id));
      assert.deepEqual(snapshot.transcript, sessions[i].transcript);
      assert.ok(!snapshot.transcript.some((m) => m.content === "rogue"));
    }
    assert.equal(f.factories, 4, "refusal occurs before handle creation");
    assert.equal(f.calls, 4);
    assert.equal(f.store.index.list().length, 4, "refusal creates no run or admission row");
    await f.restart();
    for (const thread of [t1, t2]) {
      assert.equal((await f.client.sendChatMessage(thread.id, { message: `${thread.id}-third` })).status, "succeeded");
      const chat = await f.client.chat(thread.id);
      assert.deepEqual(chat.transcript.filter((m) => m.role === "user").map((m) => m.text),
        [`${thread.id}-first`, `${thread.id}-second`, `${thread.id}-third`]);
      // Explicitly naming the correct session remains supported, not just the Chat route's default.
      const fourth = await f.raw(turn(`${thread.id}-fourth`, chat.leaf,
        ["first", "second", "third"].flatMap((name) => answered(`${thread.id}-${name}`))), { threadId: thread.id, sessionId: thread.id });
      assert.equal(fourth.status, 200, JSON.stringify(fourth)); assert.equal(fourth.body.status, "succeeded");
    }
    assert.equal(f.calls, 8);
  } finally { await f.close(); }
});

test("Chat reads the session ledger, including legacy admissions not linked to the thread", async () => {
  const f = await fixture();
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    await f.client.sendChatMessage(thread.id, { message: "first" });
    const second = await f.client.sendChatMessage(thread.id, { message: "second" });
    // Recreate a historical stateless admission: its session exists, but its thread did not when it ran.
    const storedThread = f.store.threads.get(thread.id);
    f.store.threads.delete(thread.id);
    const third = await f.raw(turn("legacy third", second.id, [...answered("first"), ...answered("second")]), { sessionId: thread.id });
    assert.equal(third.status, 200); assert.equal(third.body.status, "succeeded");
    f.store.threads.create(storedThread);
    assert.ok(!f.store.threads.runsOf(thread.id).includes(third.body.id));
    await f.restart();
    const chat = await f.client.chat(thread.id);
    assert.deepEqual(chat.transcript.filter((m) => m.role === "user").map((m) => m.text), ["first", "second", "legacy third"]);
    assert.equal(chat.leaf, third.body.id);
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "fourth" })).status, "succeeded");
    assert.equal(f.calls, 4);
  } finally { await f.close(); }
});

test("a reserved session does not block another session", async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture(async (ordinal) => { if (ordinal === 1) { entered.resolve(); await release.promise; } });
  let first;
  try {
    first = f.raw(turn("first"));
    await bounded(entered.promise);
    const other = await bounded(f.raw(turn("other"), { sessionId: "independent" }));
    assert.equal(other.status, 200); assert.equal(other.body.status, "succeeded");
    release.resolve();
    assert.equal((await first).body.status, "succeeded");
    assert.equal(f.calls, 2);
  } finally { release.resolve(); await first?.catch(() => undefined); await f.close(); }
});
