// With lease liveness on (A7 slices a1, a1.1), queued runs and chat-start reservations carry the serving incarnation, and
// the two sites that decided by PID alone (cancelOrphanedQueuedRuns, chatStartingOn) ask that incarnation's lease first.
// Two replicas share one SQLite file and one PID (both are this process); the owner's server is not registered here, so
// the PID probe alone calls a live peer gone. With lease liveness off, both sites decide as before.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { incarnation, replicaOwner } from "../../fixtures/run-store-contract-leases.js";
import { started } from "../../fixtures/run-store-contract-support.js";
import { chatStartingOn } from "../chat/send.js";
import type { StudioServerState } from "../routes/route.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";
import { cancelOrphanedQueuedRuns } from "./schedule.js";

const MINUTE = 60_000;
const AT = "2026-11-18T00:00:00.000Z";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function replicas(runtimeLeaseLiveness: boolean): Promise<readonly [StudioDevStore, StudioDevStore]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-incarnation-sites-"));
  const location = path.join(dir, "studio.sqlite");
  const a = await StudioDevStore.open({ location, runtimeLeaseLiveness });
  const b = await StudioDevStore.open({ location, runtimeLeaseLiveness });
  cleanups.push(async () => { b.close(); a.close(); await rm(dir, { recursive: true, force: true }); });
  return [a, b];
}

const serverOf = (serving: RuntimeIdentity) => replicaOwner("x", serving).server;

/** A's lease is registered; its sequence. */
const registerA = (a: StudioDevStore) => a.index.revisionOwnership.register(incarnation("a"), MINUTE);

/** The probe alone would call A alive (its server is registered in this process). */
const probeSaysAlive = () => { cleanups.push(registerLiveStudioServer(serverOf(incarnation("a")))); };

/** A queues run `id` the way run-start does, naming its serving incarnation. */
function queueOnA(a: StudioDevStore, id: string): void {
  const { id: _id, ...rest } = started(id);
  a.index.queue({ id, workflowId: rest.workflowId, createdAt: AT, workflow: rest.workflow, input: rest.input });
  a.policies.set({ runId: id, createdAt: AT,
    queuedBy: { pid: process.pid, server: serverOf(incarnation("a")), incarnation: incarnation("a") } } as never);
}

/** A chat-start reservation on A's file, as startChatTurn writes it with an incarnation (older rows have none). */
function reserveOnA(a: StudioDevStore, threadId: string): void {
  if (!a.sqlite.prepare("PRAGMA table_info(studio_chat_starts)").all().some((column) => column.name === "incarnation")) {
    a.sqlite.exec("ALTER TABLE studio_chat_starts ADD COLUMN incarnation TEXT");
  }
  a.sqlite.prepare("INSERT OR REPLACE INTO studio_chat_starts (thread_id, pid, server, incarnation) VALUES (?, ?, ?, ?)")
    .run(threadId, process.pid, serverOf(incarnation("a")), runtimeKey(incarnation("a")));
}

const chatStarting = (store: StudioDevStore, threadId: string) => chatStartingOn({ devStore: store } as unknown as StudioServerState, threadId);
const statusOf = (store: StudioDevStore, id: string) => store.index.get(id)?.status;

describe("queued runs under lease liveness", () => {
  it("a peer replica does not cancel a live-lease peer's queued run", async () => {
    const [a, b] = await replicas(true);
    registerA(a);
    queueOnA(a, "queued-live");
    expect(cancelOrphanedQueuedRuns(b)).toEqual([]);
    expect(statusOf(a, "queued-live")).toBe("queued");
  });

  it("a peer replica cancels a queued run once its incarnation's lease ended", async () => {
    const [a, b] = await replicas(true);
    const sequence = registerA(a);
    queueOnA(a, "queued-ended");
    a.index.revisionOwnership.revoke(incarnation("a"), sequence);
    probeSaysAlive();
    expect(cancelOrphanedQueuedRuns(b)).toEqual(["queued-ended"]);
    expect(statusOf(a, "queued-ended")).toBe("cancelled");
  });

  it("flag off: the PID probe decides, whatever the lease says", async () => {
    const [a, b] = await replicas(false);
    a.index.revisionOwnership.register(incarnation("a"), MINUTE);
    queueOnA(a, "queued-off");
    expect(cancelOrphanedQueuedRuns(b)).toEqual(["queued-off"]);
  });

  it("flag off: a queued run of a server live in this process is kept", async () => {
    const [a, b] = await replicas(false);
    queueOnA(a, "queued-off-live");
    probeSaysAlive();
    expect(cancelOrphanedQueuedRuns(b)).toEqual([]);
  });

  it("a queuedBy without an incarnation falls back to the PID probe", async () => {
    const [a, b] = await replicas(true);
    registerA(a);
    const { id: _id, ...rest } = started("queued-old");
    a.index.queue({ id: "queued-old", workflowId: rest.workflowId, createdAt: AT, workflow: rest.workflow, input: rest.input });
    a.policies.set({ runId: "queued-old", createdAt: AT, queuedBy: { pid: process.pid, server: serverOf(incarnation("a")) } });
    expect(cancelOrphanedQueuedRuns(b)).toEqual(["queued-old"]);
  });
});

describe("chat-start reservations under lease liveness", () => {
  it("a peer replica honours a live-lease peer's chat-start reservation", async () => {
    const [a, b] = await replicas(true);
    registerA(a);
    reserveOnA(a, "thread-live");
    expect(chatStarting(b, "thread-live")).toBe(true);
  });

  it("a peer replica ignores a chat-start reservation once the lease ended", async () => {
    const [a, b] = await replicas(true);
    const sequence = registerA(a);
    reserveOnA(a, "thread-ended");
    a.index.revisionOwnership.revoke(incarnation("a"), sequence);
    probeSaysAlive();
    expect(chatStarting(b, "thread-ended")).toBe(false);
  });

  it("flag off: the PID probe decides, whatever the lease says", async () => {
    const [a, b] = await replicas(false);
    a.index.revisionOwnership.register(incarnation("a"), MINUTE);
    reserveOnA(a, "thread-off");
    expect(chatStarting(b, "thread-off")).toBe(false);
    probeSaysAlive();
    expect(chatStarting(b, "thread-off")).toBe(true);
  });

  it("an older reservation row (no incarnation) falls back to the PID probe", async () => {
    const [a, b] = await replicas(true);
    registerA(a);
    a.sqlite.prepare("INSERT OR REPLACE INTO studio_chat_starts (thread_id, pid, server) VALUES (?, ?, ?)")
      .run("thread-old", process.pid, serverOf(incarnation("a")));
    expect(chatStarting(b, "thread-old")).toBe(false);
  });
});
