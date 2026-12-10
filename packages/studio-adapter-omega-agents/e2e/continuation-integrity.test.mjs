import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { workflowRunClaimId } from "@omega/core";
import { fixture, twoTurns, turn, answered, evidence, conflict, deferred, bounded } from "./session-fixture.mjs";

function admission(f, id) {
  return f.store.events.list(id).find(({ event }) => event.kind === "workflow.started");
}
function replaceEvent(f, id, item) {
  f.store.sqlite.prepare("UPDATE studio_run_events SET event_json = ? WHERE run_id = ? AND seq = ?")
    .run(JSON.stringify(item.event), id, item.seq);
}
async function noFile(f) {
  await assert.rejects(readFile(path.join(f.root, "approved.txt")), { code: "ENOENT" });
}
const approval = (checkpointId) => ({ checkpointId, approval: { nodeId: "agent", approved: true } });
const threadState = (page) => ({ ...page, threads: page.threads.map(({ updatedAt: _claimBookkeepingTime, ...row }) => row) });

for (const loss of ["prefix-admission", "own-admission", "predecessor-revision", "current-revision"]) {
  test(`resume validates ${loss} before its pending effect`, async () => {
    const f = await fixture({ respond: (_request, n) => n === 3
      ? { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "approved.txt", content: "one decision" } }] }
      : "answer" });
    try {
      const { thread, first } = await twoTurns(f);
      const waiting = await f.client.sendChatMessage(thread.id, { message: "approval-turn" });
      assert.equal(waiting.status, "waiting"); assert.equal(f.calls, 3);
      await f.restart(); // HTTP, SQLite and durable harness state, not an in-memory reconstruction.
      const row = f.store.index.get(waiting.id), checkpoint = row.checkpoints.at(-1);
      const saved = admission(f, loss === "own-admission" ? waiting.id : first.id);
      if (loss.endsWith("admission")) {
        f.store.sqlite.prepare("DELETE FROM studio_run_events WHERE run_id = ? AND kind = 'workflow.started'")
          .run(loss === "own-admission" ? waiting.id : first.id);
      } else if (loss === "predecessor-revision") {
        const changed = structuredClone(saved);
        changed.event.metadata.omegaAgentAdmission.sessionRevision += 100;
        replaceEvent(f, first.id, changed);
      } else {
        const steps = structuredClone(row.steps);
        steps.at(-1).output.omegaAgentSession.revision += 1;
        f.store.sqlite.prepare("UPDATE studio_runs SET steps_json = ? WHERE id = ?").run(JSON.stringify(steps), waiting.id);
      }
      const before = await evidence(f, thread.id);
      const chatBefore = await f.client.chat(thread.id);
      const result = await f.request(`runs/${waiting.id}/resume`, approval(checkpoint.id));
      assert.equal(result.status, 409);
      conflict(result, /history.*match|match.*history/i);
      assert.equal(result.body.error.code, "invalid_run");
      await noFile(f);
      const after = await evidence(f, thread.id);
      // Core's conditional claim/release updates its bookkeeping timestamp, which the thread summary
      // projects. Compare execution state exactly, and independently prove the claim was released.
      assert.deepEqual({ ...after, threads: threadState(after.threads) }, { ...before, threads: threadState(before.threads) }, "refusal must not emit, call the provider or advance the session");
      assert.deepEqual(await f.client.chat(thread.id), chatBefore);
      assert.equal(workflowRunClaimId(await f.store.runs.get(waiting.id)), undefined);
      // A pre-effect refusal must not strand a core claim. Restore only this fixture's ledger evidence.
      if (loss.endsWith("admission")) {
        const id = loss === "own-admission" ? waiting.id : first.id;
        f.store.sqlite.prepare("INSERT INTO studio_run_events (run_id, seq, kind, event_json) VALUES (?, ?, ?, ?)")
          .run(id, saved.seq, saved.event.kind, JSON.stringify(saved.event));
      } else if (loss === "predecessor-revision") replaceEvent(f, first.id, saved);
      else f.store.sqlite.prepare("UPDATE studio_runs SET steps_json = ? WHERE id = ?").run(JSON.stringify(row.steps), waiting.id);
      const resumed = await f.request(`runs/${waiting.id}/resume`, approval(checkpoint.id));
      assert.equal(resumed.status, 200, JSON.stringify(resumed));
      assert.equal(resumed.body.status, "succeeded");
      assert.equal(await readFile(path.join(f.root, "approved.txt"), "utf8"), "one decision");
      assert.equal(f.calls, 4, "only the healthy resume reaches the deterministic provider again");
    } finally { await f.close(); }
  });
}

for (const named of [false, true]) test(`healthy approval continuation keeps the complete ledger (named=${named})`, async () => {
  const f = await fixture({ respond: (_request, n) => n === 1
    ? { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "approved.txt", content: "one decision" } }] }
    : "answer" });
  try {
    const waiting = await f.request("runs", { entry: "helper", input: "approval", ...(named ? { sessionId: "plain" } : {}) });
    assert.equal(waiting.status, 200); assert.equal(waiting.body.status, "waiting");
    await f.restart();
    const checkpoint = f.store.index.get(waiting.body.id).checkpoints.at(-1);
    const resumed = await f.request(`runs/${waiting.body.id}/resume`, approval(checkpoint.id));
    assert.equal(resumed.status, 200, JSON.stringify(resumed)); assert.equal(resumed.body.status, "succeeded");
    assert.equal(f.calls, 2);
    assert.equal(await readFile(path.join(f.root, "approved.txt"), "utf8"), "one decision");
    conflict(await f.request(`runs/${waiting.body.id}/resume`, approval(checkpoint.id)));
    assert.equal(f.calls, 2);
  } finally { await f.close(); }
});

for (const invalid of ["predecessor-revision", "live-admission-revision", "prefix-admission"]) {
  test(`interrupt validates ${invalid} before cancelling the live turn`, async () => {
    const entered = deferred(), release = deferred();
    const f = await fixture({ respond: async (request, n) => {
      if (n === 3) return { toolCalls: [{ id: "read", name: "file_read", arguments: { path: "evidence.txt" } }] };
      if (n === 4) {
        entered.resolve();
        request.signal?.addEventListener("abort", () => release.resolve(), { once: true });
        await release.promise;
      }
      return "answer";
    } });
    try {
      const { thread, first, second } = await twoTurns(f);
      const pending = f.request(`threads/${thread.id}/runs`, { input: turn("third", second.id, [...answered("first"), ...answered("second")]) }, { background: true });
      await bounded(entered.promise);
      const third = await bounded(pending);
      assert.equal(third.status, 202); assert.equal(f.calls, 4);
      assert.ok((await f.snapshot(thread.id)).transcript.some((m) => m.content === "third"), "live turn is durably committed");
      if (invalid === "prefix-admission") {
        f.store.sqlite.prepare("DELETE FROM studio_run_events WHERE run_id = ? AND kind = 'workflow.started'").run(first.id);
      } else {
        const id = invalid === "predecessor-revision" ? first.id : third.body.id;
        const item = admission(f, id);
        item.event.metadata.omegaAgentAdmission.sessionRevision += 100;
        replaceEvent(f, id, item);
      }
      const before = await evidence(f, thread.id), factories = f.factories;
      const input = turn("must-refuse", third.body.id, [...answered("first"), ...answered("second"), { role: "user", content: "third" }]);
      const result = await bounded(f.request(`threads/${thread.id}/runs`, { input, multitaskStrategy: "interrupt" }));
      conflict(result);
      assert.equal(f.store.index.get(third.body.id).status, "running");
      assert.deepEqual(await evidence(f, thread.id), before);
      assert.equal(f.factories, factories);
      release.resolve();
      assert.equal((await f.client.join(third.body.id)).status, "succeeded");
    } finally { release.resolve(); await f.close(); }
  });
}

test("valid interrupt still cancels a live turn and admits its successor", async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ respond: async (request, n) => {
    if (n === 3) return { toolCalls: [{ id: "read", name: "file_read", arguments: { path: "evidence.txt" } }] };
    if (n === 4) {
      entered.resolve();
      request.signal?.addEventListener("abort", () => release.resolve(), { once: true });
      await release.promise;
    }
    return "answer";
  } });
  try {
    const { thread, second } = await twoTurns(f);
    const pending = f.request(`threads/${thread.id}/runs`, { input: turn("third", second.id, [...answered("first"), ...answered("second")]) }, { background: true });
    await bounded(entered.promise);
    const third = await bounded(pending);
    const input = turn("fourth", third.body.id, [...answered("first"), ...answered("second"), { role: "user", content: "third" }]);
    const result = await bounded(f.request(`threads/${thread.id}/runs`, { input, multitaskStrategy: "interrupt" }));
    assert.equal(result.status, 200, JSON.stringify(result)); assert.equal(result.body.status, "succeeded");
    assert.equal(f.store.index.get(third.body.id).status, "cancelled");
    assert.equal(f.calls, 5);
  } finally { release.resolve(); await f.close(); }
});
