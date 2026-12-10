import assert from "node:assert/strict";
import { test } from "node:test";
import { omegaAgentSessionId } from "@omega/studio-adapter-omega-agents";
import { listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { fixture, twoTurns, turn, answered, evidence, conflict, deferred, bounded, waitForModelStreamStarted } from "./session-fixture.mjs";

for (const loss of ["empty", "prefix", "tail", "admission-event", "revision", "external-append"]) {
  test(`admission refuses ${loss} ledger divergence before execution`, async () => {
    const f = await fixture();
    try {
      const { thread, first, second } = await twoTurns(f);
      if (loss === "empty") f.store.deleteRuns([first.id, second.id]);
      if (loss === "prefix") f.store.deleteRuns([first.id]);
      if (loss === "tail") f.store.deleteRuns([second.id]);
      if (loss === "admission-event") f.store.sqlite.prepare("DELETE FROM studio_run_events WHERE run_id = ?").run(first.id);
      if (loss === "revision") {
        const started = f.store.events.list(second.id).find(({ event }) => event.kind === "workflow.started");
        started.event.metadata.omegaAgentAdmission.sessionRevision += 1;
        f.store.sqlite.prepare("UPDATE studio_run_events SET event_json = ? WHERE run_id = ? AND seq = ?")
          .run(JSON.stringify(started.event), second.id, started.seq);
      }
      if (loss === "external-append") {
        const handle = await f.create();
        try { await handle.run({ task: "outside Studio", sessionId: omegaAgentSessionId("helper", thread.id) }); }
        finally { await handle.close(); }
      }
      const before = await evidence(f, thread.id);
      const result = await f.request(`threads/${thread.id}/chat/messages`, { message: "must refuse" });
      conflict(result, /history.*match|match.*history/i);
      assert.deepEqual(await evidence(f, thread.id), before);
    } finally { await f.close(); }
  });
}

for (const pruning of ["age", "size"]) test(`retention preserves completed session ledger at ${pruning} threshold`, async () => {
  const f = await fixture();
  try {
    const { thread } = await twoTurns(f);
    const before = await evidence(f, thread.id), chat = await f.client.chat(thread.id);
    if (pruning === "age") await f.restart(31); // Real server startup retention, using StudioDevStore's clock.
    const report = f.store.applyRetention(pruning === "size" ? { maxAgeMs: 30 * 86400e3, maxBytes: 1 } : undefined);
    assert.deepEqual(await evidence(f, thread.id), before);
    assert.deepEqual(await f.client.chat(thread.id), chat);
    assert.deepEqual(new Set(report.skippedRunIds), new Set(before.rows.map((r) => r.id)));
    if (pruning === "size") assert.ok(report.bytesAfter > 1, "over-limit protected history is reported, not pruned");
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "third" })).status, "succeeded");
    assert.deepEqual((await f.snapshot(thread.id)).transcript.filter((m) => m.role === "user").map((m) => m.content), ["first", "second", "third"]);
  } finally { await f.close(); }
});

test("retention preserves a prefix that expires before its newer tail", async () => {
  const f = await fixture();
  try {
    const { thread, first } = await twoTurns(f);
    // Age only the first row (and its core record), then use the injectable clock at server startup.
    const old = new Date(Date.now() - 31 * 86400e3).toISOString();
    f.store.sqlite.prepare("UPDATE studio_runs SET updated_at = ? WHERE id = ?").run(old, first.id);
    f.store.sqlite.prepare("UPDATE omega_workflow_runs SET updated_at = ? WHERE id = ?").run(old, first.id);
    const before = await f.client.chat(thread.id);
    await f.restart();
    assert.deepEqual(await f.client.chat(thread.id), before);
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "third" })).status, "succeeded");
  } finally { await f.close(); }
});

for (const pruning of ["age", "size"]) test(`retention preserves rejected approval turns at ${pruning} threshold`, async () => {
  const f = await fixture({ respond: (_request, n) => n === 1 ?
    { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "out.txt", content: "wait" } }] } : "answer" });
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    const run = await f.client.sendChatMessage(thread.id, { message: "waiting" });
    assert.equal(run.status, "waiting");
    const { interrupts } = await listInterrupts(f.client, { runId: run.id });
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0].kind, "approval");
    assert.equal(interrupts[0].status, "pending");
    const waiting = await evidence(f, thread.id);
    await assert.rejects(f.client.cancel(run.id), {
      status: 409, code: "run_not_cancellable",
      message: "This Omega Agents run is waiting for approval. Reject the request in the DECISION panel instead of cancelling to keep the conversation usable."
    });
    assert.equal((await f.client.getRun(run.id)).status, "waiting");
    assert.deepEqual(await evidence(f, thread.id), waiting);
    assert.deepEqual((await listInterrupts(f.client, { runId: run.id })).interrupts, interrupts);
    // End the approval turn through Reject, so retention still protects a terminal run.
    const resolved = await resolveInterrupt(f.client, interrupts[0].id, { decision: "reject", reason: "Keep the file unchanged" });
    assert.equal(resolved.interrupt.id, interrupts[0].id);
    assert.equal(resolved.interrupt.status, "resolved");
    assert.equal(resolved.interrupt.resolution.decision, "reject");
    assert.equal((await f.client.join(run.id)).status, "succeeded");
    const before = await evidence(f, thread.id), chat = await f.client.chat(thread.id);
    if (pruning === "age") await f.restart(31);
    const report = f.store.applyRetention(pruning === "size" ? { maxAgeMs: 30 * 86400e3, maxBytes: 1 } : undefined);
    assert.deepEqual(await evidence(f, thread.id), before);
    assert.deepEqual(await f.client.chat(thread.id), chat);
    assert.ok(report.skippedRunIds.includes(run.id));
  } finally { await f.close(); }
});

for (const input of ["plain", "chat"]) test(`delete tombstones the session against a later stateless ${input} run`, async () => {
  const f = await fixture();
  try {
    const { thread } = await twoTurns(f);
    const snapshot = await f.snapshot(thread.id);
    assert.equal((await f.request(`threads/${thread.id}`, undefined, { method: "DELETE" })).status, 200);
    await f.restart();
    const before = await evidence(f, thread.id), factories = f.factories;
    conflict(await f.request("runs", { entry: "helper", sessionId: thread.id, input: input === "plain" ? "new" : turn("new") }), /deleted|tombston/i);
    assert.deepEqual(await evidence(f, thread.id), before);
    assert.deepEqual(await f.snapshot(thread.id), snapshot);
    assert.equal(f.factories, factories, "tombstone rejects before creating the handle");
  } finally { await f.close(); }
});

for (const unlinked of [false, true]) test(`delete refuses a newest turn waiting at a durable approval (unlinked=${unlinked})`, async () => {
  const f = await fixture({ respond: (_request, n) => n === 1 ?
    { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "out.txt", content: "wait" } }] } : "answer" });
  try {
    const thread = await f.client.createThread({ entryId: "helper" });
    const run = await f.client.sendChatMessage(thread.id, { message: "waiting" });
    assert.equal(run.status, "waiting");
    if (unlinked) f.store.threads.unlinkThread(thread.id); // Historical admission predating its thread link.
    const { interrupts } = await listInterrupts(f.client, { runId: run.id });
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0].kind, "approval");
    assert.equal(interrupts[0].status, "pending");
    const before = await evidence(f, thread.id);
    conflict(await f.request(`threads/${thread.id}`, undefined, { method: "DELETE" }), /approval|waiting/i);
    assert.deepEqual(await evidence(f, thread.id), before);
    await assert.rejects(f.client.cancel(run.id), {
      status: 409, code: "run_not_cancellable",
      message: "This Omega Agents run is waiting for approval. Reject the request in the DECISION panel instead of cancelling to keep the conversation usable."
    });
    assert.equal((await f.client.getRun(run.id)).status, "waiting");
    assert.deepEqual(await evidence(f, thread.id), before);
    assert.deepEqual((await listInterrupts(f.client, { runId: run.id })).interrupts, interrupts);
    const resolved = await resolveInterrupt(f.client, interrupts[0].id, { decision: "reject", reason: "Keep the file unchanged" });
    assert.equal(resolved.interrupt.id, interrupts[0].id);
    assert.equal(resolved.interrupt.status, "resolved");
    assert.equal(resolved.interrupt.resolution.decision, "reject");
    assert.equal((await f.client.join(run.id)).status, "succeeded");
    assert.equal((await f.request(`threads/${thread.id}`, undefined, { method: "DELETE" })).status, 200);
    conflict(await f.request("runs", { entry: "helper", sessionId: thread.id, input: "new" }), /deleted|tombston/i);
  } finally { await f.close(); }
});

for (const action of ["copy", "rollback"]) for (const manifest of ["removed", "redeclared"]) {
  test(`${action} uses recorded workflow after manifest is ${manifest}`, async () => {
    const f = await fixture({ respond: (_request, n) => n < 3 ? "answer" :
      { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "out.txt", content: "wait" } }] } });
    try {
      const { thread } = await twoTurns(f);
      const waiting = await f.client.sendChatMessage(thread.id, { message: "waiting" });
      assert.equal(waiting.status, "waiting");
      if (manifest === "removed") f.project.entries = [];
      else f.project.entries[0] = { ...f.project.entries[0], kind: "workflow" };
      await f.restart();
      const before = await evidence(f, thread.id), factories = f.factories;
      const result = action === "copy" ? await f.request(`threads/${thread.id}/copy`, {}) : await f.request(`runs/${waiting.id}/cancel?action=rollback`, {});
      conflict(result, /append-only/);
      assert.deepEqual(await evidence(f, thread.id), before);
      assert.equal(f.factories, factories);
    } finally { await f.close(); }
  });
}

for (const sessionId of ["named", "experiment-sample-row"]) test(`rerun refuses append into ${sessionId} instead of claiming replay`, async () => {
  const f = await fixture();
  try {
    const run = await f.request("runs", { entry: "helper", sessionId, input: "first task" });
    assert.equal(run.status, 200); assert.equal(run.body.status, "succeeded");
    const before = await evidence(f, sessionId), factories = f.factories;
    conflict(await f.request(`runs/${run.body.id}/rerun`, {}), /append-only|session/i);
    assert.deepEqual(await evidence(f, sessionId), before);
    assert.equal(f.factories, factories);
    assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_run_lineage").get().n, 0);
  } finally { await f.close(); }
});

test("an explicit new task may append to an intact plain named session", async () => {
  const f = await fixture();
  try {
    for (const input of ["first task", "next task"]) {
      const run = await f.request("runs", { entry: "helper", sessionId: "plain", input });
      assert.equal(run.status, 200); assert.equal(run.body.status, "succeeded");
      await f.restart();
    }
    assert.deepEqual((await f.snapshot("plain")).transcript.filter((m) => m.role === "user").map((m) => m.content), ["first task", "next task"]);
  } finally { await f.close(); }
});

test("unnamed stateless rerun still replays in a fresh session", async () => {
  const f = await fixture();
  try {
    const first = await f.request("runs", { entry: "helper", input: "first task" });
    const second = await f.request(`runs/${first.body.id}/rerun`, {});
    assert.equal(second.status, 200); assert.equal(second.body.status, "succeeded");
    assert.notEqual(second.body.id, first.body.id);
    assert.equal(f.calls, 2);
  } finally { await f.close(); }
});

test("server default rollback is reject, not a blanket refusal on idle Omega Agents threads", async () => {
  const f = await fixture({ defaultMultitaskStrategy: "rollback" });
  try {
    const { thread } = await twoTurns(f);
    const rows = f.store.index.list();
    for (const row of rows) assert.equal(f.store.policies.get(row.id).multitaskStrategy, "reject");
    assert.equal((await f.client.sendChatMessage(thread.id, { message: "third" })).status, "succeeded");
  } finally { await f.close(); }
});

for (const invalid of ["stale-tail", "wrong-history", "duplicate-turn"]) test(`interrupt validates ${invalid} before cancelling a live turn`, async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ respond: async (request, n) => {
    if (n === 3) return { toolCalls: [{ id: "read", name: "file_read", arguments: { path: "evidence.txt" } }] };
    if (n !== 4) return "answer";
    entered.resolve();
    request.signal?.addEventListener("abort", () => release.resolve(), { once: true });
    await release.promise;
    return "answer";
  } });
  try {
    const { thread, first, second } = await twoTurns(f);
    const pending = f.request(`threads/${thread.id}/runs`, { input: turn("third", second.id, [...answered("first"), ...answered("second")]) }, { background: true });
    await bounded(entered.promise);
    const third = await bounded(pending);
    await waitForModelStreamStarted(f, third.body.id, 1);
    const before = await evidence(f, thread.id), factories = f.factories;
    assert.ok(before.snapshot.transcript.some((m) => m.content === "third"), "fixture has durably committed the live turn");
    const input = invalid === "stale-tail" ? turn("rogue", first.id, answered("first")) :
      invalid === "wrong-history" ? turn("rogue", third.body.id, []) :
        turn("third", third.body.id, [...answered("first"), ...answered("second"), { role: "user", content: "third" }]);
    conflict(await bounded(f.request(`threads/${thread.id}/runs`, { input, multitaskStrategy: "interrupt" })), /append-only/);
    assert.deepEqual(await evidence(f, thread.id), before);
    assert.equal(f.factories, factories);
    assert.equal(f.store.index.get(third.body.id).status, "running");
    release.resolve();
    assert.equal((await f.client.join(third.body.id)).status, "succeeded");
  } finally { release.resolve(); await f.close(); }
});
