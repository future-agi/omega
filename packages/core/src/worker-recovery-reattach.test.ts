import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileAgentMailboxStore,
  InMemoryAgentMailboxStore,
  OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL,
  applyOmegaWorkerRecoveryPlan,
  createAgentEndpoint,
  createAgentMailboxSession,
  createAgentMailboxSnapshot,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaWorkerRecoveryPlanFromSessions,
  omegaRecoverableWorkerSessionFromInteractiveSession,
  recoveryRedeliveryId,
  type AgentMailboxStore,
  type CreateOmegaInteractiveWorkerSessionFromMailboxSnapshotOptions,
  type OmegaWorkerRecoverySessionPort,
  type OmegaWorkerRecoveryTransition
} from "./index.js";

/**
 * B3 — orchestrator-crash -> worker-reattach INTEGRATION test.
 *
 * This proves the WHOLE recovery thread end-to-end at the store level, with NO real process
 * spawning, using the REAL derivation chain that production uses after a crash:
 *
 *   durable mailbox store (the only state that survives the dead orchestrator)
 *     -> createAgentMailboxSnapshot                       (durable session snapshot)
 *     -> createOmegaInteractiveWorkerSessionFromMailboxSnapshot
 *     -> omegaRecoverableWorkerSessionFromInteractiveSession / createOmegaWorkerRecoveryPlanFromSessions
 *     -> applyOmegaWorkerRecoveryPlan                      (the executor under proof)
 *
 * The plan is NEVER hand-built here (that would just re-test the unit executor); every assertion
 * rides the snapshot -> session -> plan derivation so the integration is what is exercised.
 *
 * The orchestrator "death" is simulated by pinning the snapshot/turn timestamps to the crash time
 * (`CRASH`) and running recovery much later (`RECOVERY`); the durable snapshot is then stale past
 * the default staleness threshold, so an in-flight (active) worker is presumed orphaned and its
 * unacknowledged work is re-delivered. The session "status transition" is the recovery DECISION
 * recorded through the injected session port (the interactive-session status enum is derived
 * elsewhere; the executor records the lossless decision, per its own contract).
 */

const CRASH = "2026-06-02T00:30:00.000Z"; // orchestrator died here, mid-work
const RECOVERY = "2026-06-02T01:00:00.000Z"; // reconciler runs 30 min later (> default 5 min stale)

const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main", name: "Main" });
const worker = createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" });

/**
 * Durable, idempotent recovery-transition port. Models a real durable store: the recovery
 * decision for a (planId, sessionId) is recorded exactly once; a re-applied plan returns `false`
 * (already applied) without recording a duplicate. This is what lets us assert "the orphaned work
 * is recovered EXACTLY ONCE" at the session-transition layer too.
 */
class DurableRecoverySessionPort implements OmegaWorkerRecoverySessionPort {
  readonly transitions: OmegaWorkerRecoveryTransition[] = [];
  private readonly seen = new Set<string>();

  async applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean> {
    const key = `${transition.planId}::${transition.sessionId}`;
    if (this.seen.has(key)) {
      return false;
    }
    this.seen.add(key);
    this.transitions.push(transition);
    return true;
  }
}

function seedSession(store: AgentMailboxStore): Promise<unknown> {
  return store.saveSession(
    createAgentMailboxSession({
      id: "mbx-crash",
      objective: "Coordinate a delegated worker through to a result.",
      createdAt: "2026-06-02T00:00:00.000Z",
      participants: [
        { endpoint: main, role: "main", required: true },
        { endpoint: worker, role: "worker" }
      ]
    })
  );
}

/** Supervisor -> worker delegation that the worker had claimed but not finished when the crash hit. */
function appendClaimedDelegation(store: AgentMailboxStore, id: string): Promise<unknown> {
  return store.appendDelivery({
    id,
    sessionId: "mbx-crash",
    createdAt: CRASH,
    status: "claimed",
    message: { id: `m-${id}`, from: main, to: worker, intent: "delegation", content: `Do the work for ${id}.`, timestamp: CRASH },
    threadId: "thread-crash",
    requiresAck: true
  });
}

/** Worker -> supervisor progress turn (makes the session bidirectional) left unacknowledged in-flight. */
function appendUnackedProgress(store: AgentMailboxStore, id: string): Promise<unknown> {
  return store.appendDelivery({
    id,
    sessionId: "mbx-crash",
    createdAt: CRASH,
    status: "queued",
    message: { id: `m-${id}`, from: worker, to: main, intent: "status", content: `In-flight progress ${id}.`, timestamp: CRASH },
    threadId: "thread-crash",
    requiresAck: true
  });
}

/** Build the durable snapshot exactly as production would after the crash (pinned to CRASH time). */
async function snapshotAtCrash(store: AgentMailboxStore) {
  return store.snapshot("mbx-crash").then((live) =>
    // store.snapshot() stamps generatedAt = now; re-stamp it to the crash time so the recoverable
    // session's derived lastActivityAt reflects the dead orchestrator, not the live reconciler.
    createAgentMailboxSnapshot(live.session, live.deliveries, { generatedAt: CRASH })
  );
}

/** Run the FULL derivation: snapshot -> interactive session -> recovery plan (never hand-built). */
function planFromSnapshot(
  snapshot: Awaited<ReturnType<typeof snapshotAtCrash>>,
  sessionOptions: CreateOmegaInteractiveWorkerSessionFromMailboxSnapshotOptions = {}
) {
  const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, { capturedAt: CRASH, ...sessionOptions });
  const plan = createOmegaWorkerRecoveryPlanFromSessions([session], { at: RECOVERY });
  return { session, plan };
}

describe("orchestrator-crash -> worker-reattach (store-level integration)", () => {
  describe("kill-after-delivery: an in-flight orphaned worker is recovered exactly once", () => {
    it("derives a restart plan from the durable snapshot and re-delivers the orphaned work once", async () => {
      const mailbox = new InMemoryAgentMailboxStore();
      await seedSession(mailbox);
      await appendClaimedDelegation(mailbox, "d-deleg");
      await appendUnackedProgress(mailbox, "d-progress");

      const snapshot = await snapshotAtCrash(mailbox);
      // The interactive session derives bidirectional + active NATURALLY (no forced status here),
      // so the plan derivation is genuinely exercised end-to-end.
      const { session, plan } = planFromSnapshot(snapshot);

      // The recoverable view extracted from the real session carries the in-flight (unacked) work.
      const recoverable = omegaRecoverableWorkerSessionFromInteractiveSession(session);
      expect(recoverable.status).toBe("active");
      expect(recoverable.deliveryRefs).toEqual(["d-deleg", "d-progress"]);

      // The crash is stale past the default threshold, so the session is presumed orphaned -> restart.
      expect(plan.restart).toEqual(["mbx-crash"]);
      expect(plan.resume).toEqual([]);
      expect(plan.redeliver).toEqual(["d-deleg", "d-progress"]);
      expect(plan.recoveryStatus).toBe("degraded");

      const sessions = new DurableRecoverySessionPort();
      const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });

      expect(execution.protocol).toBe(OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL);
      expect(execution.counts).toMatchObject({
        restarted: 1,
        transitionsApplied: 1,
        redelivered: 2,
        alreadyRedelivered: 0,
        missing: 0
      });

      // EXACTLY ONCE: each orphaned delivery was re-queued exactly once, under its deterministic id,
      // pointing back at the original via parentDeliveryId — no duplicates.
      for (const original of ["d-deleg", "d-progress"]) {
        const redeliveryId = recoveryRedeliveryId(plan.fingerprint, original);
        const children = (await mailbox.listDeliveries({ sessionId: "mbx-crash" })).filter(
          (delivery) => delivery.parentDeliveryId === original
        );
        expect(children).toHaveLength(1);
        expect(children[0]?.id).toBe(redeliveryId);
        expect(children[0]?.status).toBe("queued");
        expect(children[0]?.metadata).toMatchObject({ recoveryRedeliveredFrom: original, recoveryPlanId: plan.planId });
      }

      // The session's recovery decision (its "status transition") was recorded exactly once.
      expect(sessions.transitions).toHaveLength(1);
      expect(sessions.transitions[0]).toMatchObject({ sessionId: "mbx-crash", decision: "restart", planId: plan.planId });
    });

    it("is idempotent: re-applying the same recovery plan after a flaky reconciler recovers nothing new", async () => {
      const mailbox = new InMemoryAgentMailboxStore();
      await seedSession(mailbox);
      await appendClaimedDelegation(mailbox, "d-deleg");
      await appendUnackedProgress(mailbox, "d-progress");

      // Derive the plan ONCE from the durable crash snapshot; the recovery contract is keyed on this
      // plan (its fingerprint scopes the deterministic re-delivery ids). A reconciler that crashes
      // and restarts re-applies the SAME persisted plan — which is exactly what we re-apply here.
      const { plan } = planFromSnapshot(await snapshotAtCrash(mailbox));
      const sessions = new DurableRecoverySessionPort();

      const first = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
      expect(first.counts).toMatchObject({ redelivered: 2, alreadyRedelivered: 0, transitionsApplied: 1 });
      const afterFirst = await mailbox.listDeliveries({ sessionId: "mbx-crash" });

      const second = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
      expect(second.counts).toMatchObject({ redelivered: 0, alreadyRedelivered: 2, restarted: 1, transitionsApplied: 0 });

      // EXACTLY ONCE across both applies: no new deliveries, still one child per orphan.
      const afterSecond = await mailbox.listDeliveries({ sessionId: "mbx-crash" });
      expect(afterSecond.length).toBe(afterFirst.length);
      for (const original of ["d-deleg", "d-progress"]) {
        const children = afterSecond.filter((delivery) => delivery.parentDeliveryId === original);
        expect(children).toHaveLength(1);
      }

      // The session transition was recorded once total; the second receipt honestly differs.
      expect(sessions.transitions).toHaveLength(1);
      expect(second.fingerprint).not.toBe(first.fingerprint);

      // A third apply is stable and still appends nothing.
      const third = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
      expect(third.fingerprint).toBe(second.fingerprint);
      expect((await mailbox.listDeliveries({ sessionId: "mbx-crash" })).length).toBe(afterFirst.length);
    });

    it("CHARACTERIZATION (finding B): re-DERIVING a plan from a partially-recovered store duplicates work", async () => {
      // Idempotency is keyed on RE-APPLYING THE SAME PLAN. Re-DERIVING a fresh plan from a store that
      // already holds re-deliveries is NOT idempotent: the re-deliveries are fresh queued/unacked
      // deliveries that the next snapshot folds into the recoverable refs, so the derived plan has a
      // different fingerprint -> recoveryRedeliveryId (scoped to plan.fingerprint) differs -> the
      // executor cannot recognise the prior re-delivery and appends a SECOND copy of the orphaned work.
      // This characterizes current behavior so the recovery flow stays on the "persist + re-apply the
      // same plan" path (the B2 plan-file model), never "re-derive from a partially-recovered store".
      const mailbox = new InMemoryAgentMailboxStore();
      await seedSession(mailbox);
      await appendClaimedDelegation(mailbox, "d-deleg");
      await appendUnackedProgress(mailbox, "d-progress");

      const { plan: plan1 } = planFromSnapshot(await snapshotAtCrash(mailbox));
      const sessions = new DurableRecoverySessionPort();
      await applyOmegaWorkerRecoveryPlan(plan1, { mailbox, sessions });

      // Re-derive from the now-mutated store (mimics a reconciler that re-plans instead of re-applying).
      const { plan: plan2 } = planFromSnapshot(await snapshotAtCrash(mailbox));
      expect(plan2.fingerprint).not.toBe(plan1.fingerprint);
      await applyOmegaWorkerRecoveryPlan(plan2, { mailbox, sessions });

      // The original delegation now has TWO distinct re-delivery children (the duplicate-execution
      // sharp edge). Documented, not "fixed" — executor edits are out of scope for B3.
      const children = (await mailbox.listDeliveries({ sessionId: "mbx-crash" })).filter(
        (delivery) => delivery.parentDeliveryId === "d-deleg"
      );
      expect(children.length).toBeGreaterThan(1);
    });
  });

  describe("kill-at-0%: a delegation the worker never started", () => {
    it("naturally derives a one-directional orphan as needs_input (no re-delivery) — see integration note", async () => {
      const mailbox = new InMemoryAgentMailboxStore();
      await seedSession(mailbox);
      // Only a single supervisor->worker delegation queued; the worker died before replying, so the
      // session is one-directional. The real derivation classifies this NOT-bidirectional session as
      // `blocked` -> needs_input. Nothing is re-delivered. This documents the real thread behavior.
      await appendClaimedDelegation(mailbox, "d-deleg");

      const { session, plan } = planFromSnapshot(await snapshotAtCrash(mailbox));
      expect(session.status).toBe("blocked");
      expect(session.metrics.bidirectional).toBe(false);
      expect(plan.needsInput).toEqual(["mbx-crash"]);
      expect(plan.redeliver).toEqual([]);

      const sessions = new DurableRecoverySessionPort();
      const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
      expect(execution.counts).toMatchObject({ needsInput: 1, redelivered: 0, restarted: 0 });
      expect(sessions.transitions[0]).toMatchObject({ sessionId: "mbx-crash", decision: "needs_input" });
    });

    it("when treated as an active in-flight delegation (forced status), recovers the single queued unit exactly once", async () => {
      const mailbox = new InMemoryAgentMailboxStore();
      await seedSession(mailbox);
      await appendClaimedDelegation(mailbox, "d-deleg");

      // Force the captured status to `active`: this models an orchestrator that crashed at 0% with a
      // single delegation already handed to the worker (an in-flight unit), without needing a synthetic
      // worker reply. The rest of the thread (refs, plan, executor) is still derived.
      const { session, plan } = planFromSnapshot(await snapshotAtCrash(mailbox), { status: "active" });
      const recoverable = omegaRecoverableWorkerSessionFromInteractiveSession(session);
      expect(recoverable.status).toBe("active");
      expect(recoverable.deliveryRefs).toEqual(["d-deleg"]);
      expect(plan.restart).toEqual(["mbx-crash"]);
      expect(plan.redeliver).toEqual(["d-deleg"]);

      const sessions = new DurableRecoverySessionPort();
      const first = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
      expect(first.counts).toMatchObject({ restarted: 1, redelivered: 1, transitionsApplied: 1 });

      const redeliveryId = recoveryRedeliveryId(plan.fingerprint, "d-deleg");
      const requeued = await mailbox.getDelivery(redeliveryId);
      expect(requeued?.status).toBe("queued");
      expect(requeued?.parentDeliveryId).toBe("d-deleg");

      // Idempotent: a second apply recovers nothing new.
      const afterFirst = (await mailbox.listDeliveries({ sessionId: "mbx-crash" })).length;
      const second = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
      expect(second.counts).toMatchObject({ redelivered: 0, alreadyRedelivered: 1, transitionsApplied: 0 });
      expect((await mailbox.listDeliveries({ sessionId: "mbx-crash" })).length).toBe(afterFirst);
      expect(sessions.transitions).toHaveLength(1);
    });
  });

  describe("durable crash survival (FileAgentMailboxStore reopened on the same path)", () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), "omega-recovery-reattach-"));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("recovers orphaned work from a snapshot persisted before the crash and reloaded after", async () => {
      const filePath = path.join(dir, "mailbox.json");

      // --- Pre-crash: a live orchestrator writes the durable mailbox state, then dies. ---
      const before = new FileAgentMailboxStore(filePath);
      await seedSession(before);
      await appendClaimedDelegation(before, "d-deleg");
      await appendUnackedProgress(before, "d-progress");

      // --- Post-crash: a FRESH store instance reattaches to the same durable file (no in-memory
      // supervision survived); recovery is planned from what was persisted. ---
      const after = new FileAgentMailboxStore(filePath);
      const { plan } = planFromSnapshot(await snapshotAtCrash(after));
      expect(plan.restart).toEqual(["mbx-crash"]);
      expect(plan.redeliver).toEqual(["d-deleg", "d-progress"]);

      const sessions = new DurableRecoverySessionPort();
      const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox: after, sessions });
      expect(execution.counts).toMatchObject({ restarted: 1, redelivered: 2 });

      // The re-deliveries are durably persisted: a third store instance on the same path sees them,
      // exactly once each (proves the recovery survived past the executor's own process too).
      const reread = new FileAgentMailboxStore(filePath);
      for (const original of ["d-deleg", "d-progress"]) {
        const children = (await reread.listDeliveries({ sessionId: "mbx-crash" })).filter(
          (delivery) => delivery.parentDeliveryId === original
        );
        expect(children).toHaveLength(1);
        expect(children[0]?.id).toBe(recoveryRedeliveryId(plan.fingerprint, original));
      }
    });
  });

  /**
   * The strongest crash proof: a REAL orchestrator OS process writes its in-flight work to the
   * durable mailbox, then is `SIGKILL`ed mid-task. SIGKILL is uncatchable — no `finally`, no flush,
   * no graceful handoff runs — so the ONLY thing that survives the dead orchestrator is what was
   * already on disk. A fresh reconciler process-space then reclaims the orphaned work through the
   * exact production derivation (snapshot -> session -> plan -> executor). This closes the limitation
   * the store-level tests above call out by name ("NO real process spawning").
   *
   * The child is run with the workspace `tsx` against the core SOURCE (core needs no built dist of
   * its own) and writes the SAME durable records the store-level helpers do (pinned to CRASH), so
   * the recovery path is identical — the only new variable under proof is the real OS-level
   * process death. It is emitted as `.mts` so it loads as ESM, which is what production is; see
   * the note on the fixture source below.
   *
   * `tsx` is a LAUNCHER, not a runtime: it spawns `node --import <loader> <file>`, so the
   * orchestrator is a GRANDCHILD of this test and the handle returned by `spawn` is not the process
   * under proof. The kill is therefore addressed to the process GROUP, and the child announces its
   * own pid so the assertion can name the corpse. Signalling the handle alone would satisfy
   * `signal === "SIGKILL"` while the orchestrator kept running as an orphan of PID 1 — proving
   * recovery-after-launcher-death, which is not the claim above.
   */
  describe("live orchestrator process is SIGKILLed mid-task (real OS crash)", () => {
    const HERE = path.dirname(fileURLToPath(import.meta.url));
    const REPO_ROOT = path.resolve(HERE, "../../..");
    const CORE_INDEX = path.join(HERE, "index.ts");
    const TSX_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
    let dir: string;

    /**
     * `tsx` is a LAUNCHER: it spawns `node --import <loader> <file>` as its own child, so the
     * orchestrator under proof is a GRANDCHILD of this test. Killing the handle we hold kills the
     * launcher and orphans the orchestrator to PID 1, where it hangs on its interval forever.
     * Every process here is therefore reaped by GROUP, and the group is recorded so an aborted run
     * (a vitest timeout runs no in-test cleanup) still reaps it.
     */
    const POSIX = process.platform !== "win32";
    let reapGroupPid: number | undefined;

    const reapSpawnedGroup = (): void => {
      if (reapGroupPid === undefined) return;
      try {
        if (POSIX) process.kill(-reapGroupPid, "SIGKILL");
        else process.kill(reapGroupPid, "SIGKILL");
      } catch {
        /* already reaped */
      }
      reapGroupPid = undefined;
    };

    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), "omega-recovery-sigkill-"));
    });

    afterEach(async () => {
      reapSpawnedGroup();
      await rm(dir, { recursive: true, force: true });
    });

    function orchestratorChildSource(): string {
      // Async-IIFE child (no top-level `await`, so it does not itself require ESM). Writes its
      // claimed in-flight work durably, signals "CLAIMED", then hangs forever (mid-task) until the
      // parent SIGKILLs it.
      //
      // The child is written as `.mts`, and that extension is LOAD-BEARING. It is not about this
      // file's own syntax: the ENTRY file's module format decides which `exports` condition Node
      // applies to the WHOLE import graph beneath it. A `.ts` entry in an OS temp dir is
      // format-ambiguous (no `package.json` above it declares `"type": "module"`), so `tsx` loads
      // it as CommonJS, resolution switches to the `require` condition, and the first workspace
      // package reached through core's index that publishes an import-only `exports` map -
      // `@omega/memory/stores` - dies at import time with ERR_PACKAGE_PATH_NOT_EXPORTED, before
      // the orchestrator ever claims work. Import-only is the deliberate contract for these
      // packages (the publish-hygiene suite asserts every export exposes exactly one JS
      // condition), and production runs ESM, so the FIXTURE is what must match production.
      // The cross-process lease tests in sandbox.test.ts hit the same wall and pass
      // `--input-type=module` for the same reason.
      return [
        `import { FileAgentMailboxStore, createAgentMailboxSession, createAgentEndpoint } from ${JSON.stringify(CORE_INDEX)};`,
        `const storePath = process.argv[2];`,
        `const CRASH = ${JSON.stringify(CRASH)};`,
        `void (async () => {`,
        `  const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main", name: "Main" });`,
        `  const worker = createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" });`,
        `  const store = new FileAgentMailboxStore(storePath);`,
        `  await store.saveSession(createAgentMailboxSession({ id: "mbx-crash", objective: "Coordinate a delegated worker through to a result.", createdAt: "2026-06-02T00:00:00.000Z", participants: [{ endpoint: main, role: "main", required: true }, { endpoint: worker, role: "worker" }] }));`,
        `  await store.appendDelivery({ id: "d-deleg", sessionId: "mbx-crash", createdAt: CRASH, status: "claimed", message: { id: "m-d-deleg", from: main, to: worker, intent: "delegation", content: "Do the work for d-deleg.", timestamp: CRASH }, threadId: "thread-crash", requiresAck: true });`,
        `  await store.appendDelivery({ id: "d-progress", sessionId: "mbx-crash", createdAt: CRASH, status: "queued", message: { id: "m-d-progress", from: worker, to: main, intent: "status", content: "In-flight progress d-progress.", timestamp: CRASH }, threadId: "thread-crash", requiresAck: true });`,
        // Durable in-flight work is now fully flushed and unlocked. Announce readiness, then hang.
        // The beacon carries the orchestrator's OWN pid. `tsx` runs this file in a CHILD of the
        // launcher the test spawned, so the pid the test holds is NOT the process under proof.
        `  process.stdout.write("CLAIMED " + process.pid + "\\n");`,
        `  setInterval(() => {}, 1 << 30);`,
        `})().catch((error) => { console.error(error); process.exit(1); });`,
        ``
      ].join("\n");
    }

    it("recovers a SIGKILLed orchestrator's orphaned in-flight work, exactly once, idempotently", async () => {
      expect(existsSync(TSX_BIN), `workspace tsx present at ${TSX_BIN}`).toBe(true);
      const filePath = path.join(dir, "mailbox.json");
      const childPath = path.join(dir, "orchestrator-child.mts");
      await writeFile(childPath, orchestratorChildSource(), "utf8");

      // `detached` makes the launcher a process-group leader; the orchestrator grandchild inherits
      // that group, so one negative-pid signal reaches BOTH. Deliberately not `unref`ed — the test
      // still needs the launcher's exit event.
      const child = spawn(TSX_BIN, [childPath, filePath], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: POSIX
      });
      reapGroupPid = child.pid;
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });

      // Wait until the real process has DURABLY persisted its claimed work (its "CLAIMED" beacon),
      // and learn the pid of the process that actually did it.
      let orchestratorPid = 0;
      let claimTimer: ReturnType<typeof setTimeout> | undefined;
      let rejectClaim: ((error: Error) => void) | undefined;
      const earlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (claimTimer !== undefined) clearTimeout(claimTimer);
        rejectClaim?.(new Error(`orchestrator child exited before claiming work (code=${code} signal=${signal}); stderr:\n${stderr}`));
      };
      await new Promise<void>((resolve, reject) => {
        rejectClaim = reject;
        claimTimer = setTimeout(() => reject(new Error(`orchestrator child never claimed work in time; stderr:\n${stderr}`)), 45_000);
        child.once("exit", earlyExit);
        let out = "";
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
          const beacon = /CLAIMED (\d+)/u.exec(out);
          if (beacon) { orchestratorPid = Number.parseInt(beacon[1]!, 10); clearTimeout(claimTimer); resolve(); }
        });
      });
      // Registered above, so this actually removes it — otherwise the stale listener fires on the
      // deliberate SIGKILL below and rejects an already-settled promise.
      child.removeListener("exit", earlyExit);
      expect(orchestratorPid, "orchestrator announced its own pid").toBeGreaterThan(0);

      // Real OS crash: SIGKILL is uncatchable — no flush, no cleanup, no graceful handoff.
      // Signal the GROUP. Signalling the handle would kill only the `tsx` launcher and leave the
      // orchestrator running as an orphan of PID 1, which is what this test used to do.
      const exited = new Promise<NodeJS.Signals | null>((resolve) => {
        child.once("exit", (_code, signal) => resolve(signal));
      });
      if (POSIX) process.kill(-child.pid!, "SIGKILL");
      else child.kill("SIGKILL");
      const signal = await exited;
      reapGroupPid = undefined;
      expect(signal, "child was force-killed (not a graceful exit)").toBe("SIGKILL");

      // The claim under proof is about the ORCHESTRATOR, not its launcher. Name it and watch it die,
      // or this test measures the death of a process that never held the work.
      await vi.waitFor(() => {
        expect(() => process.kill(orchestratorPid, 0), "orchestrator process is gone").toThrow();
      }, { timeout: 5_000 });

      // A fresh reconciler process-space: only the durable file survived the dead orchestrator.
      const after = new FileAgentMailboxStore(filePath);
      const { plan } = planFromSnapshot(await snapshotAtCrash(after));
      expect(plan.restart).toEqual(["mbx-crash"]);
      expect(plan.redeliver).toEqual(["d-deleg", "d-progress"]);

      const sessions = new DurableRecoverySessionPort();
      const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox: after, sessions });
      expect(execution.protocol).toBe(OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL);
      expect(execution.counts).toMatchObject({ restarted: 1, redelivered: 2 });

      // The orphaned work of the killed process is durably re-delivered exactly once.
      const reread = new FileAgentMailboxStore(filePath);
      for (const original of ["d-deleg", "d-progress"]) {
        const children = (await reread.listDeliveries({ sessionId: "mbx-crash" })).filter(
          (delivery) => delivery.parentDeliveryId === original
        );
        expect(children).toHaveLength(1);
        expect(children[0]?.id).toBe(recoveryRedeliveryId(plan.fingerprint, original));
      }

      // Idempotent: if the reconciler itself restarts and re-applies, it does NOT double-deliver.
      const second = await applyOmegaWorkerRecoveryPlan(plan, { mailbox: reread, sessions });
      expect(second.counts).toMatchObject({ redelivered: 0, alreadyRedelivered: 2 });
    }, 60_000);
  });
});
