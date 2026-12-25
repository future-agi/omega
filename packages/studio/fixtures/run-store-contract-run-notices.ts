// The run notices a store queues when a run's attempt ends, run against BOTH stores: the SQLite store's
// StudioRunNotices.queueFor is the reference, and the Postgres store must queue the same bytes in the same write as the
// run's end. Opened with run events on (StudioRunEventsOptions), a store queues a notice in the write that ends an
// attempt; opened without, it queues nothing. Two handles on one location, as two replicas on one database.
import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import type { StudioRunLineage } from "@omega/studio-protocol";
import type { StudioAskedRunStore } from "../src/runs/asked-run-store.js";
import type { StudioRunEventsOptions } from "../src/runs/run-index.js";
import type { StudioRunRecordsStore } from "../src/runs/run-store-records.js";
import { AT, TRACE, checkpoint, owner, started, type RunStoreContractHandle, type RunStoreContractOptions } from "./run-store-contract-support.js";

/** What a run's request named: the webhook and its context (runs/durability.ts StudioRunWebhook). */
export interface ContractWebhook { readonly webhook: string | null; readonly webhookContext: { readonly [key: string]: unknown } | null }

export interface RunNoticeContractHandle extends RunStoreContractHandle {
  /** Records the webhook a run's request named, as the server does when it admits the run. */
  setWebhook(runId: string, webhook: ContractWebhook): Promise<void>;
  /** The logs of the agents a run asked. */
  readonly askedRuns: StudioAskedRunStore;
  /** Records that a run was made from another, as a copy of its thread does. */
  setLineage(runId: string, lineage: StudioRunLineage): Promise<void>;
}

export type RunNoticeContractFactory = (location: string, runEvents: StudioRunEventsOptions | undefined) => Promise<RunNoticeContractHandle>;

const LEGACY: StudioRunEventsOptions = { environment: "production", revision: 3 };
const DIRECT: StudioRunEventsOptions = { environment: "production", revision: 3, directOrigins: ["https://hooks.example.test"] };
const HOOK: ContractWebhook = { webhook: "https://hooks.example.test/run-ended", webhookContext: { customer: "c-1", tags: ["a", "b"] } };
const PROGRESS = { steps: [], checkpoints: [checkpoint("c1"), checkpoint("c2")], at: "2026-11-18T00:00:05.000Z" };
const END = "2026-11-18T00:00:09.000Z";

const USED = "2026-11-18T00:00:02.000Z";
/** A recorded model call that reported `usage`; `prompt` is what it was asked. */
const modelCall = (usage: JsonObject | null, prompt = "hi", timestamp = USED): JsonObject => ({
  kind: "studio.model.called", timestamp, workflowId: "flow", nodeId: "input", metadata: { modelCall: { callId: "c", model: "m", prompt: [{ role: "user", content: prompt }], usage } }
});
const tokens = (inputTokens: number, outputTokens: number): JsonObject => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
/** What each notice of the run says it used, oldest first. */
const usages = async (store: StudioRunRecordsStore, id: string): Promise<unknown[]> => (await store.notices.forRun(id)).map((row) => (JSON.parse(row.body) as { usage: unknown }).usage);
const used = (input: number, output: number, calls: number) => ({ input_tokens: input, output_tokens: output, total_tokens: input + output, model_calls: calls });

type Ending = (store: StudioRunRecordsStore, id: string) => Promise<void>;

/** Every way an attempt ends that queues a notice: name, and the write that ends the run `id` (started, owned by a1). */
const ENDINGS: readonly (readonly [string, Ending])[] = [
  ["settle succeeded", (s, id) => s.index.settle(id, owner("a1"), "succeeded", PROGRESS)],
  ["settle failed", (s, id) => s.index.settle(id, owner("a1"), "failed", PROGRESS)],
  ["settle waiting", (s, id) => s.index.settle(id, owner("a1"), "waiting", PROGRESS)],
  ["cancelOwned", async (s, id) => { expect(await s.index.cancelOwned(id, "a1", END)).toBe(true); }],
  ["interrupt", async (s, id) => { expect(await s.index.interrupt(id, "a1", END)).toBe(true); }],
  ["endGone", async (s, id) => { expect(await s.index.endGone(id, "a1", END)).toBe("interrupted"); }]
];

/** A notice's body with the one value that is time-derived (its id) taken out, so two stores' bytes compare field by field. */
function normalised(body: string): unknown {
  const parsed = JSON.parse(body) as { notice_id?: string };
  return { ...parsed, notice_id: typeof parsed.notice_id === "string" ? "<id>" : parsed.notice_id };
}

async function ended(handle: RunNoticeContractHandle, id: string, ending: Ending, webhook: ContractWebhook | undefined) {
  await handle.store.index.start(started(id), owner("a1"));
  if (webhook !== undefined) await handle.setWebhook(id, webhook);
  await ending(handle.store, id);
  return (await handle.store.notices.forRun(id)).map((row) => ({
    attempt: row.attempt, kind: row.kind, environment: row.environment, state: row.state, tries: row.tries, nextTryAt: row.nextTryAt,
    createdAt: row.createdAt, body: normalised(row.body)
  }));
}

export function runStoreRunNoticeContract(name: string, makeStore: RunNoticeContractFactory, options: RunStoreContractOptions): void {
  /** Opens `count` handles on one fresh location with `runEvents`, runs `body`, closes them. */
  async function withNoticeHandles(runEvents: StudioRunEventsOptions | undefined, count: number, body: (handles: readonly RunNoticeContractHandle[]) => Promise<void>) {
    const where = await options.location();
    const handles: RunNoticeContractHandle[] = [];
    try {
      for (let index = 0; index < count; index += 1) handles.push(await makeStore(where.location, runEvents));
      await body(handles);
    } finally {
      for (const handle of handles.reverse()) await handle.close();
      await where.cleanup();
    }
  }

  describe(`run store contract: ${name}: run notices queued by the write that ends an attempt`, () => {
    for (const [label, runEvents] of [["legacy central delivery", LEGACY], ["direct delivery", DIRECT]] as const) {
      for (const [ending, end] of ENDINGS) {
        it(`${label}: ${ending} queues one notice with the body the reference store builds`, async () => {
          await withNoticeHandles(runEvents, 1, async ([handle]) => {
            const queued = await ended(handle!, "r1", end, HOOK);
            // Pinned shape, so a store that queues nothing, or a different notice, fails here and not only against the other store.
            // A legacy store notifies only an attempt that ended, never a wait; a direct one also notifies a wait.
            if (runEvents === LEGACY && ending === "settle waiting") { expect(queued).toEqual([]); return; }
            expect(queued).toHaveLength(1);
            const [notice] = queued;
            expect(notice).toMatchObject({ attempt: 1, environment: "production", state: "pending", tries: 0 });
            const body = notice!.body as { protocol: string; run: Record<string, unknown> };
            expect(body.protocol).toBe(runEvents === DIRECT ? "omega-run-callback/v1" : "omega-deploy-run-event/v1");
            expect(body.run).toMatchObject({ id: "r1", workflow_id: "flow", revision: 3, environment: "production", attempt: 1, webhook: HOOK.webhook, webhook_context: HOOK.webhookContext });
          });
        });
      }
    }

    it("a settled run's notice is, field by field, the notice contract's body (the same literal on every store)", async () => {
      await withNoticeHandles(LEGACY, 1, async ([handle]) => {
        const [notice] = await ended(handle!, "lit", ENDINGS[0]![1], HOOK);
        expect(notice).toEqual({
          attempt: 1, kind: "end", environment: "production", state: "pending", tries: 0, nextTryAt: PROGRESS.at, createdAt: PROGRESS.at,
          body: {
            protocol: "omega-deploy-run-event/v1", notice_id: "<id>", event: "run.completed",
            run: {
              id: "lit", thread_id: null, assistant_id: null, workflow_id: "flow", revision: 3, environment: "production", status: "succeeded", attempt: 1,
              trigger: { kind: "api", cron_id: null }, created_at: AT, started_at: AT, ended_at: PROGRESS.at, supersteps: 2, error: null,
              trace_id: TRACE, preset: null, webhook: HOOK.webhook, webhook_context: HOOK.webhookContext
            },
            usage: null
          }
        });
      });
    });

    it("a wait of a direct-delivery run queues a run.waiting notice, then the end queues its own", async () => {
      await withNoticeHandles(DIRECT, 1, async ([handle]) => {
        const store = handle!.store;
        await store.index.start(started("w1"), owner("a1"));
        await handle!.setWebhook("w1", HOOK);
        await store.index.settle("w1", owner("a1"), "waiting", PROGRESS);
        expect((await store.notices.forRun("w1")).map((row) => [row.attempt, row.kind])).toEqual([[1, "wait"]]);
        expect(await store.index.claim("w1", owner("a2"), { from: ["waiting"], lastCheckpointId: "c2", at: AT })).toBe(true);
        await store.index.settle("w1", owner("a2"), "succeeded", PROGRESS);
        expect((await store.notices.forRun("w1")).map((row) => [row.attempt, row.kind])).toEqual([[1, "wait"], [2, "end"]]);
      });
    });

    it("a run that never started (failed while queued) queues its notice as attempt 1", async () => {
      await withNoticeHandles(LEGACY, 1, async ([handle]) => {
        const store = handle!.store;
        await store.index.queue({ id: "q1", workflowId: "flow", createdAt: AT, workflow: started("q1").workflow, input: { input: {} } });
        expect(await store.index.failQueued("q1", END)).toBe(true);
        const rows = await store.notices.forRun("q1");
        expect(rows.map((row) => [row.attempt, row.kind])).toEqual([[1, "end"]]);
        expect(JSON.parse(rows[0]!.body)).toMatchObject({ event: "run.failed", run: { started_at: null, attempt: 1 } });
      });
    });

    it("a stale attempt's settle queues no notice", async () => {
      await withNoticeHandles(LEGACY, 2, async ([a, b]) => {
        await a!.store.index.start(started("st"), owner("a1"));
        expect(await a!.store.index.interrupt("st", "a1", END)).toBe(true);
        expect(await b!.store.index.claim("st", owner("b2"), { from: ["interrupted"], lastCheckpointId: "c1", at: AT })).toBe(true);
        const kept = (await a!.store.notices.forRun("st")).map((row) => row.noticeId);
        await expect(a!.store.index.settle("st", owner("a1"), "succeeded", PROGRESS)).rejects.toThrow();
        expect((await b!.store.notices.forRun("st")).map((row) => row.noticeId)).toEqual(kept);
      });
    });

    it("a configured webhook is delivered once: both replicas see the one notice, and it leaves the queue once", async () => {
      await withNoticeHandles(DIRECT, 2, async ([a, b]) => {
        await a!.store.index.start(started("once"), owner("a1"));
        await a!.setWebhook("once", HOOK);
        await a!.store.index.settle("once", owner("a1"), "succeeded", PROGRESS);
        // The second replica ending the same attempt (a retry of the write) is refused by the owner fence and queues nothing.
        await expect(b!.store.index.settle("once", owner("a1"), "succeeded", PROGRESS)).rejects.toThrow();
        const [fromA, fromB] = [await a!.store.notices.due("2999-01-01T00:00:00.000Z", 10), await b!.store.notices.due("2999-01-01T00:00:00.000Z", 10)];
        expect(fromA.map((row) => row.noticeId)).toEqual(fromB.map((row) => row.noticeId));
        expect(fromA).toHaveLength(1);
        expect(JSON.parse(fromA[0]!.body)).toMatchObject({ event: "run.completed", run: { webhook: HOOK.webhook, webhook_context: HOOK.webhookContext } });
        expect(await b!.store.notices.pendingCount()).toBe(1);
        await b!.store.notices.sent(fromA[0]!.noticeId, "2026-11-18T00:01:00.000Z", { eventId: "evt-1", webhookStatus: "queued" });
        await a!.store.notices.sent(fromA[0]!.noticeId, "2026-11-18T00:01:01.000Z", { eventId: "evt-2", webhookStatus: "queued" });
        expect(await a!.store.notices.due("2999-01-01T00:00:00.000Z", 10)).toEqual([]);
        expect(await b!.store.notices.get(fromA[0]!.noticeId)).toMatchObject({ state: "sent", tries: 1, eventId: "evt-1" });
      });
    });

    describe("what the run used", () => {
      it("is the run's total until each notice, every call once: interrupted, continued to a failure", async () => {
        await withNoticeHandles(LEGACY, 1, async ([handle]) => {
          const store = handle!.store;
          await store.index.start(started("u1"), owner("a1"));
          await store.events.append("u1", "a1", modelCall(tokens(10, 5)));
          await store.events.append("u1", "a1", modelCall(null));
          expect(await store.index.interrupt("u1", "a1", END)).toBe(true);
          expect(await store.index.claim("u1", owner("a2"), { from: ["interrupted"], lastCheckpointId: "c1", at: AT })).toBe(true);
          await store.events.append("u1", "a2", modelCall({ inputTokens: 100, outputTokens: 20, reasoningTokens: 30, totalTokens: 150 }));
          await store.index.settle("u1", owner("a2"), "failed", PROGRESS);
          expect(await usages(store, "u1")).toEqual([used(10, 5, 2), used(110, 55, 3)]);
        });
      });

      it("is on a direct wait, a stop and a cancel too", async () => {
        await withNoticeHandles(DIRECT, 1, async ([handle]) => {
          const store = handle!.store;
          await store.index.start(started("u2"), owner("a1"));
          await handle!.setWebhook("u2", HOOK);
          await store.events.append("u2", "a1", modelCall(tokens(10, 5)));
          await store.index.settle("u2", owner("a1"), "waiting", PROGRESS);
          expect(await store.index.cancelUnowned("u2", ["waiting"], END)).toBe(true);
          expect(await usages(store, "u2")).toEqual([used(10, 5, 1), used(10, 5, 1)]);
        });
      });

      it("counts the agents the run asked, which send no notice of their own", async () => {
        await withNoticeHandles(LEGACY, 1, async ([handle]) => {
          const store = handle!.store;
          await store.index.start(started("u3"), owner("a1"));
          await store.events.append("u3", "a1", modelCall(tokens(10, 5)));
          for (const [id, asker] of [["asked", "u3"], ["asked-by-asked", "asked"]] as const) {
            const run = { id, traceId: TRACE, agentId: id, askId: id, startedAt: AT, askedBy: { runId: asker, callId: "c", agentId: "a", agentName: "A" } };
            expect(await handle!.askedRuns.record("u3", "a1", { kind: "start", run, ...(asker === "u3" ? {} : { nested: true as const }) })).toBe(true);
            expect(await handle!.askedRuns.record("u3", "a1", { kind: "event", id, seq: 1, event: { kind: "workflow.started", timestamp: AT, metadata: { quoted: '"kind":"studio.model.called"' } } })).toBe(true);
            expect(await handle!.askedRuns.record("u3", "a1", { kind: "event", id, seq: 2, event: modelCall(tokens(100, 50)) })).toBe(true);
          }
          await store.index.settle("u3", owner("a1"), "succeeded", PROGRESS);
          expect(await usages(store, "u3")).toEqual([used(210, 105, 3)]);
        });
      });

      it("counts a long run whole, whatever its prompts hold", async () => {
        await withNoticeHandles(LEGACY, 1, async ([handle]) => {
          const store = handle!.store;
          await store.index.start(started("u4"), owner("a1"));
          // A NUL and half an emoji: texts a database's own JSON functions refuse.
          for (let index = 0; index < 101; index += 1) await store.events.append("u4", "a1", modelCall(tokens(2, 1), `cut \u0000 here \ud83d`));
          await store.index.settle("u4", owner("a1"), "succeeded", PROGRESS);
          expect(await usages(store, "u4")).toEqual([used(202, 101, 101)]);
        });
      });

      it("leaves out what a copied run brought from the run it was copied from", async () => {
        await withNoticeHandles(LEGACY, 1, async ([handle]) => {
          const store = handle!.store;
          await store.index.start(started("u5"), owner("a1"));
          await store.events.append("u5", "a1", modelCall(tokens(1_000, 500)));
          await handle!.setLineage("u5", { relation: "copy", parentRunId: "origin", parentCheckpointId: null, parentStep: null, rootRunId: "origin", editedNodeIds: [], inheritedNodeIds: [], reason: null,
            createdAt: "2026-11-18T00:00:03.000Z" });
          await store.events.append("u5", "a1", modelCall(tokens(10, 5), "after the copy", "2026-11-18T00:00:04.000Z"));
          await store.index.settle("u5", owner("a1"), "succeeded", PROGRESS);
          expect(await usages(store, "u5")).toEqual([used(10, 5, 1)]);
        });
      });

      it("is null for a started run with no recorded call, and zero for one that never started", async () => {
        await withNoticeHandles(LEGACY, 1, async ([handle]) => {
          const store = handle!.store;
          await store.index.start(started("u6"), owner("a1"));
          await store.index.settle("u6", owner("a1"), "succeeded", PROGRESS);
          await store.index.queue({ id: "u7", workflowId: "flow", createdAt: AT, workflow: started("u7").workflow, input: { input: {} } });
          expect(await store.index.failQueued("u7", END)).toBe(true);
          expect([...await usages(store, "u6"), ...await usages(store, "u7")]).toEqual([null, used(0, 0, 0)]);
        });
      });
    });

    describe("controls: nothing is queued", () => {
      it("a store opened without run events queues nothing for any ending", async () => {
        await withNoticeHandles(undefined, 1, async ([handle]) => {
          for (const [index, [, end]] of ENDINGS.entries()) expect(await ended(handle!, `c-${String(index)}`, end, HOOK)).toEqual([]);
          expect(await handle!.store.notices.pendingCount()).toBe(0);
        });
      });

      it("a direct-delivery run that names no webhook queues nothing", async () => {
        await withNoticeHandles(DIRECT, 1, async ([handle]) => {
          for (const [index, [, end]] of ENDINGS.entries()) expect(await ended(handle!, `d-${String(index)}`, end, undefined)).toEqual([]);
        });
      });

      it("a direct-delivery run whose webhook is null queues nothing", async () => {
        await withNoticeHandles(DIRECT, 1, async ([handle]) => {
          expect(await ended(handle!, "n1", ENDINGS[0]![1], { webhook: null, webhookContext: null })).toEqual([]);
        });
      });

      it("an ending that changes no row queues nothing", async () => {
        await withNoticeHandles(LEGACY, 1, async ([handle]) => {
          const store = handle!.store;
          expect(await store.index.failQueued("missing", END)).toBe(false);
          expect(await store.index.cancelUnowned("missing", ["queued"], END)).toBe(false);
          expect(await store.index.interrupt("missing", "a1", END)).toBe(false);
          expect(await store.notices.pendingCount()).toBe(0);
        });
      });
    });
  });
}

