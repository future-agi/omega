import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  FileOmegaWorkerRecoverySessionStore,
  InMemoryAgentMailboxStore,
  InMemoryOmegaDelegatedWorkArtifactStore,
  InMemoryOmegaWorkerRecoverySessionStore,
  applyOmegaWorkerRecoveryPlan,
  createAgentEndpoint,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaWorkerRecoveryPlan,
  omegaRecoverableWorkerSessionFromInteractiveSession,
  recoverOmegaWorkerSessionsFromArtifacts,
  recoveryRedeliveryId,
  type AgentMailboxStore,
  type OmegaWorkerRecoveryMailboxPort
} from "./index.js";

/**
 * Worker recovery under the states a crash leaves: unreadable or duplicated snapshots, a corrupt store file, a
 * mailbox that dies mid-recovery, and two boots recovering the same crash at once.
 */
const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main" });
const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
const AT = "2026-06-11T01:00:00.000Z";
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-recovery-hard-"));
  dirs.push(dir);
  return dir;
}

async function seed(mailbox: AgentMailboxStore, deliveries = 2) {
  await mailbox.saveSession({
    id: "s1",
    objective: "work",
    createdAt: "2026-06-11T00:00:00.000Z",
    participants: [{ endpoint: main, role: "main", required: true }, { endpoint: worker, role: "worker", required: true }]
  });
  for (let i = 1; i <= deliveries; i += 1) {
    await mailbox.appendDelivery({
      id: `d${i}`,
      sessionId: "s1",
      message: { from: main, to: worker, intent: "delegation", content: `task ${i}`, timestamp: `2026-06-11T00:0${i}:00.000Z` },
      requiresAck: true
    });
  }
  return createOmegaInteractiveWorkerSessionFromMailboxSnapshot(await mailbox.snapshot("s1"), { capturedAt: "2026-06-11T00:05:00.000Z", status: "active" });
}

describe("worker recovery plan: unreadable and duplicated snapshots", () => {
  it("a session whose last activity cannot be read is presumed orphaned and its work re-delivered, never resumed", () => {
    for (const lastActivityAt of ["", "not a date", "2026-13-45T99:99:99Z"]) {
      const plan = createOmegaWorkerRecoveryPlan({ at: AT, sessions: [{ id: "s", status: "active", lastActivityAt, deliveryRefs: ["d1"] }] });
      expect(plan.restart).toEqual(["s"]);
      expect(plan.resume).toEqual([]);
      expect(plan.redeliver).toEqual(["d1"]);
      expect(plan.decisions[0]!.reason).toMatch(/last activity .*unreadable/);
    }
  });

  it("refuses an unreadable recovery time instead of treating every session as just active", () => {
    expect(() => createOmegaWorkerRecoveryPlan({ at: "yesterday", sessions: [{ id: "s", status: "active", lastActivityAt: AT }] })).toThrow(RangeError);
  });

  it("two snapshots of one session: each decides, so the older one's in-flight work is still re-delivered", () => {
    const stale = { id: "s", status: "active" as const, lastActivityAt: "2026-06-10T00:00:00.000Z", deliveryRefs: ["old-d"] };
    const fresh = { id: "s", status: "active" as const, lastActivityAt: "2026-06-11T00:59:30.000Z" };
    for (const sessions of [[stale, fresh], [fresh, stale]]) {
      const plan = createOmegaWorkerRecoveryPlan({ at: AT, sessions });
      expect(plan.totalSessions).toBe(2);
      expect(plan.decisions.map((d) => d.decision).sort()).toEqual(["restart", "resume"]);
      expect(plan.redeliver).toEqual(["old-d"]);
    }
  });

  it("last activity is compared as an instant, not as text (+05:30 turns around a Z capture)", async () => {
    const session = await seed(new InMemoryAgentMailboxStore(), 1);
    const later = {
      ...session,
      capturedAt: "2026-06-11T00:30:00.000Z",
      // 05:59+05:30 is 00:29Z: earlier than the capture, though it sorts after it as text.
      turns: session.turns.map((turn) => ({ ...turn, at: "2026-06-11T05:59:00.000+05:30" }))
    };
    expect(omegaRecoverableWorkerSessionFromInteractiveSession(later).lastActivityAt).toBe("2026-06-11T00:30:00.000Z");
    const after = { ...later, turns: later.turns.map((turn) => ({ ...turn, at: "2026-06-11T06:31:00.000+05:30" })) };
    expect(omegaRecoverableWorkerSessionFromInteractiveSession(after).lastActivityAt).toBe("2026-06-11T06:31:00.000+05:30");
  });

  it("property: every snapshot decides, and every restarted snapshot's refs are re-delivered exactly once", () => {
    let seedValue = 7;
    const rand = () => (seedValue = (seedValue * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const statuses = ["active", "ready", "blocked", "failed"] as const;
    for (let round = 0; round < 200; round += 1) {
      const sessions = Array.from({ length: 1 + Math.floor(rand() * 6) }, (_, i) => ({
        id: `s${Math.floor(rand() * 4)}`,
        status: statuses[Math.floor(rand() * statuses.length)]!,
        lastActivityAt: rand() < 0.15 ? "garbage" : new Date(Date.parse(AT) - Math.floor(rand() * 600_000)).toISOString(),
        deliveryRefs: [`r${i}`, `r${Math.floor(rand() * 3)}`]
      }));
      const plan = createOmegaWorkerRecoveryPlan({ at: AT, sessions });
      // One decision per snapshot; no restarted snapshot's in-flight work is dropped; each ref is re-delivered once.
      expect(plan.decisions.map((d) => d.sessionId).sort()).toEqual(sessions.map((s) => s.id).sort());
      expect(new Set(plan.redeliver).size).toBe(plan.redeliver.length);
      const restarted = plan.decisions.flatMap((d, i) => (d.decision === "restart" ? [i] : []));
      expect(restarted.length).toBe(plan.restart.length);
      for (const s of sessions.filter((s) => s.status !== "failed" && s.status !== "blocked" && (Number.isNaN(Date.parse(s.lastActivityAt)) || Date.parse(AT) - Date.parse(s.lastActivityAt) > 300_000))) {
        for (const ref of s.deliveryRefs) expect(plan.redeliver).toContain(ref);
      }
    }
  });
});

describe("worker recovery execution: crashes and races", () => {
  it("a mailbox that dies mid-recovery: the re-run finishes the work without a duplicate", async () => {
    const mailbox = new InMemoryAgentMailboxStore();
    const session = await seed(mailbox, 3);
    const plan = createOmegaWorkerRecoveryPlan({ at: AT, staleAfterMs: 1, sessions: [omegaRecoverableWorkerSessionFromInteractiveSession(session)] });
    let appends = 0;
    const dying: OmegaWorkerRecoveryMailboxPort = {
      getDelivery: (id) => mailbox.getDelivery(id),
      appendDelivery: async (input) => {
        appends += 1;
        if (appends === 2) throw new Error("disk full");
        return mailbox.appendDelivery(input);
      }
    };
    const sessions = new InMemoryOmegaWorkerRecoverySessionStore();
    await expect(applyOmegaWorkerRecoveryPlan(plan, { mailbox: dying, sessions })).rejects.toThrow("disk full");
    const rerun = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
    expect(rerun.counts).toMatchObject({ redelivered: 2, alreadyRedelivered: 1, missing: 0 });
    const all = await mailbox.listDeliveries({ sessionId: "s1" });
    for (const id of ["d1", "d2", "d3"]) {
      expect(all.filter((d) => d.parentDeliveryId === id)).toHaveLength(1);
    }
  });

  it("two boots recover the same crash at once over one mailbox file and one transition file", async () => {
    const dir = scratch();
    const mailboxPath = path.join(dir, "mailbox.json");
    const transitionsPath = path.join(dir, "transitions.json");
    const session = await seed(new FileAgentMailboxStore(mailboxPath), 2);
    const artifacts = new InMemoryOmegaDelegatedWorkArtifactStore();
    await artifacts.save({ id: "snap", artifact: session });
    const boot = () => recoverOmegaWorkerSessionsFromArtifacts({
      artifacts,
      mailbox: new FileAgentMailboxStore(mailboxPath),
      sessions: new FileOmegaWorkerRecoverySessionStore(transitionsPath),
      planOptions: { at: AT, staleAfterMs: 1, planId: "boot-plan" }
    });
    const [a, b] = await Promise.all([boot(), boot()]);
    const all = await new FileAgentMailboxStore(mailboxPath).listDeliveries({ sessionId: "s1" });
    expect(all.filter((d) => d.parentDeliveryId !== undefined).map((d) => d.id).sort()).toEqual(
      ["d1", "d2"].map((id) => recoveryRedeliveryId(a!.plan.fingerprint, id)).sort()
    );
    expect(a!.execution.counts.transitionsApplied + b!.execution.counts.transitionsApplied).toBe(1);
    expect(await new FileOmegaWorkerRecoverySessionStore(transitionsPath).listTransitions()).toHaveLength(1);
  });

  it("a corrupt transition file fails the recovery loudly and is left as it was", async () => {
    const dir = scratch();
    const transitionsPath = path.join(dir, "transitions.json");
    writeFileSync(transitionsPath, '{"version":1,"keys":["boot-plan::s1::rest');
    const store = new FileOmegaWorkerRecoverySessionStore(transitionsPath);
    await expect(store.applyRecoveryTransition({ sessionId: "s1", decision: "restart", planId: "boot-plan", at: AT })).rejects.toThrow(SyntaxError);
    expect(readFileSync(transitionsPath, "utf8")).toBe('{"version":1,"keys":["boot-plan::s1::rest');
  });

  it("boot skips records that are not session snapshots and is a no-op when none is", async () => {
    const artifacts = { list: async () => [{ artifact: null }, { artifact: { sessionId: "half" } }, { artifact: "garbage" }, { artifact: { protocol: "x", turns: "no" } }] };
    const result = await recoverOmegaWorkerSessionsFromArtifacts({
      artifacts,
      mailbox: new InMemoryAgentMailboxStore(),
      sessions: new InMemoryOmegaWorkerRecoverySessionStore()
    });
    expect(result).toBeUndefined();
  });
});
