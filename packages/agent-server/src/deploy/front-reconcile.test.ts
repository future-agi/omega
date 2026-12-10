// The pure decision for a cutover that crashed under a front: every observed state converges to one serving target.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalDeployError, localNames, markFrontRetargeted, readLocalRecord, reservePendingCutover, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import { reconcilePendingCutover } from "./revision-cutover.js";

const MODULE = "./front-reconcile.js";
interface Observed { frontRunning: boolean; frontTargetGeneration: number | null; frontTargetRevision: number | null;
  candidateRunning: boolean; oldRunning: boolean; candidateHealthy: boolean }
interface Plan { actions: Array<Record<string, unknown>>; serving: "old" | "new" | "none"; failure?: string }
type Decide = (record: unknown, observed: Observed, options?: { authority: "candidate" | "previous" }) => Plan;
const decideFront = async (): Promise<Decide> => ((await import(/* @vite-ignore */ MODULE)) as { decideFrontReconcile: Decide }).decideFrontReconcile;

const STEP = { fromGeneration: 1, toGeneration: 2, fromRevision: 1, toRevision: 2 };
const FIRST = { fromGeneration: 0, toGeneration: 1, fromRevision: 1, toRevision: 2 };
const FRONT = { containerId: "c".repeat(64), network: "n", generation: 1, targetRevision: 1 };
/** `front` null means the record has no front yet. */
const record = (frontTarget: unknown, phase = "reserved", front: unknown = FRONT) => ({
  name: "d", current: 1, ...(front === null ? {} : { front }), pendingCutover: { phase, frontTarget, candidateContainerId: "b".repeat(64), previous: { containerId: "a".repeat(64) } } });
const seen = (over: Partial<Observed>): Observed => ({ frontRunning: true, frontTargetGeneration: 1, frontTargetRevision: 1, candidateRunning: true,
  oldRunning: true, candidateHealthy: true, ...over });
const kinds = (plan: Plan) => plan.actions.map((item) => item.action);

describe("deciding a crashed front cutover", () => {
  it("reserved but not retargeted: the old target keeps serving and the candidate stops", async () => {
    const plan = (await decideFront())(record(STEP), seen({}));
    expect(plan.serving).toBe("old");
    expect(plan.actions).toEqual([{ action: "stop-candidate" }, { action: "settle-record", serving: "old", frontGeneration: 1, frontRevision: 1 }]);
  });

  it("retargeted but the old revision not stopped: the new target keeps serving and the old revision stops", async () => {
    const plan = (await decideFront())(record(STEP, "retargeted"), seen({ frontTargetGeneration: 2, frontTargetRevision: 2 }), { authority: "candidate" });
    expect(plan.serving).toBe("new");
    expect(plan.actions).toEqual([{ action: "stop-old-revision" }, { action: "settle-record", serving: "new", frontGeneration: 2, frontRevision: 2 }]);
  });

  it("a retarget write that landed but never reached the record, with the candidate gone, restores the old target at a higher generation", async () => {
    const plan = (await decideFront())(record(STEP), seen({ frontTargetGeneration: 2, frontTargetRevision: 2, candidateRunning: false, candidateHealthy: false }));
    expect(plan.serving).toBe("old");
    expect(plan.actions).toEqual([{ action: "retarget-front", generation: 3, revision: 1 }, { action: "settle-record", serving: "old", frontGeneration: 3, frontRevision: 1 }]);
  });

  it("a front that is not running restarts on the recorded target, the old one above every generation the cutover named", async () => {
    const decide = await decideFront();
    const old = decide(record(STEP), seen({ frontRunning: false, frontTargetGeneration: null, frontTargetRevision: null }));
    expect(kinds(old).slice(0, 2)).toEqual(["start-front", "retarget-front"]);
    expect(old.actions[1]).toEqual({ action: "retarget-front", generation: 3, revision: 1 });
    const fresh = decide(record(STEP, "retargeted"), seen({ frontRunning: false, frontTargetGeneration: null, frontTargetRevision: null }), { authority: "candidate" });
    expect(fresh.actions.slice(0, 2)).toEqual([{ action: "start-front" }, { action: "retarget-front", generation: 2, revision: 2 }]);
  });

  it("an unhealthy candidate after the retarget restores the old target while the old revision runs", async () => {
    const plan = (await decideFront())(record(STEP, "retargeted"), seen({ frontTargetGeneration: 2, frontTargetRevision: 2, candidateHealthy: false }));
    expect(plan.serving).toBe("old");
    expect(plan.actions).toEqual([{ action: "retarget-front", generation: 3, revision: 1 }, { action: "stop-candidate" },
      { action: "settle-record", serving: "old", frontGeneration: 3, frontRevision: 1 }]);
  });

  it("an unhealthy candidate after the retarget with the old revision gone reports one failure line and changes nothing", async () => {
    const plan = (await decideFront())(record(STEP, "retargeted"), seen({ frontTargetGeneration: 2, frontTargetRevision: 2, candidateHealthy: false, oldRunning: false }));
    expect(plan.serving).toBe("none");
    expect(plan.actions).toEqual([]);
    expect(plan.failure).toMatch(/^[^\n]+$/);
  });

  it("first-front migration: while the old container still holds the port the candidate stops and no front is recorded", async () => {
    const plan = (await decideFront())(record(FIRST, "reserved", null), seen({ frontRunning: false, frontTargetGeneration: null, frontTargetRevision: null }));
    expect(plan.actions).toEqual([{ action: "stop-candidate" }, { action: "settle-record", serving: "old", frontGeneration: 0, frontRevision: 1 }]);
  });

  it("first-front migration mid-gap: the old container has released the port and the front starts on the candidate", async () => {
    const decide = await decideFront();
    const gap = seen({ frontRunning: false, frontTargetGeneration: null, frontTargetRevision: null, oldRunning: false });
    expect((decide(record(FIRST, "reserved", null), gap, { authority: "candidate" })).actions).toEqual([{ action: "start-front" },
      { action: "retarget-front", generation: 1, revision: 2 }, { action: "settle-record", serving: "new", frontGeneration: 1, frontRevision: 2 }]);
    const sick = decide(record(FIRST, "reserved", null), { ...gap, candidateHealthy: false });
    expect(sick.actions).toEqual([{ action: "start-old-revision" }, { action: "stop-candidate" }, { action: "settle-record", serving: "old", frontGeneration: 0, frontRevision: 1 }]);
  });

  it("refuses a front target that does not fit the record, with the file's error type", async () => {
    const decide = await decideFront();
    expect(() => decide(record({ ...STEP, toGeneration: 5 }), seen({}))).toThrow(LocalDeployError);
    expect(() => decide(record(STEP, "reserved", null), seen({}))).toThrow(LocalDeployError);
    expect(() => decide(record(STEP, "retargeted"), seen({}))).toThrow(LocalDeployError);
    expect(() => decide({ name: "d", pendingCutover: { phase: "reserved" } }, seen({}))).toThrow(LocalDeployError);
  });

  it("an activated candidate keeps serving: the front moves to it and the fenced old boot stops, even before any retarget was written", async () => {
    const plan = (await decideFront())(record(STEP), seen({}), { authority: "candidate" });
    expect(plan.serving).toBe("new");
    expect(plan.actions).toEqual([{ action: "retarget-front", generation: 2, revision: 2 }, { action: "stop-old-revision" },
      { action: "settle-record", serving: "new", frontGeneration: 2, frontRevision: 2 }]);
  });

  it("an activated candidate that is unhealthy reports one failure line rather than restoring the fenced old boot", async () => {
    const plan = (await decideFront())(record(STEP, "retargeted"), seen({ frontTargetGeneration: 2, frontTargetRevision: 2, candidateHealthy: false }), { authority: "candidate" });
    expect(plan.serving).toBe("none");
    expect(plan.actions).toEqual([]);
    expect(plan.failure).toMatch(/^[^\n]+$/);
  });

  it("when the previous boot holds authority the front returns to it even if it already points at the candidate", async () => {
    const plan = (await decideFront())(record(STEP, "retargeted"), seen({ frontTargetGeneration: 2, frontTargetRevision: 2 }), { authority: "previous" });
    expect(plan.serving).toBe("old");
    expect(plan.actions).toEqual([{ action: "retarget-front", generation: 3, revision: 1 }, { action: "stop-candidate" },
      { action: "settle-record", serving: "old", frontGeneration: 3, frontRevision: 1 }]);
  });

  it("refuses an observation whose fields have the wrong type", async () => {
    const decide = await decideFront();
    expect(() => decide(record(STEP), { ...seen({}), frontTargetGeneration: undefined as never })).toThrow(LocalDeployError);
    expect(() => decide(record(STEP), { ...seen({}), frontRunning: "yes" as never })).toThrow(LocalDeployError);
    expect(() => decide(record(STEP), { ...seen({}), frontTargetRevision: 1.5 })).toThrow(LocalDeployError);
  });

  it("never writes a generation at or below the one observed, and a restarted front takes the old target above every generation the cutover named", async () => {
    const decide = await decideFront();
    for (const authority of [undefined, "candidate", "previous"] as const) for (const phase of ["reserved", "retargeted"]) for (const target of [STEP, FIRST])
      for (const running of [true, false]) for (const rev of [1, 2]) for (const gen of [1, 2, 3]) for (const cand of [true, false]) for (const old of [true, false]) {
        const first = target === FIRST;
        let plan: Plan;
        try { plan = decide(record(target, phase, first ? null : FRONT),
          seen({ frontRunning: running, frontTargetGeneration: running ? gen : null, frontTargetRevision: running ? rev : null, candidateRunning: cand, candidateHealthy: cand, oldRunning: old }),
          authority === undefined ? undefined : { authority }); }
        catch (error) {
          // Only a front that contradicts the confirmed retarget is refused.
          expect(error).toBeInstanceOf(LocalDeployError);
          expect(phase === "retargeted" && running && rev === target.fromRevision && gen <= target.toGeneration).toBe(true);
          continue;
        }
        for (const action of plan.actions) {
          if (action.action === "retarget-front" && running) expect(action.generation as number > gen || (action.generation === gen && action.revision === rev)).toBe(true);
          if (action.action === "retarget-front" && !running && action.revision === target.fromRevision) expect(action.generation as number).toBeGreaterThan(target.toGeneration);
          if (action.action === "settle-record") expect(action.frontGeneration as number).toBeGreaterThanOrEqual(target.fromGeneration);
          if (action.action === "settle-record" && action.serving === "old" && !first && phase === "retargeted") expect(action.frontGeneration as number).toBeGreaterThan(target.toGeneration);
        }
      }
  });

  it("without proven authority the plan never moves serving to the candidate", async () => {
    const decide = await decideFront();
    const gap = { frontRunning: false, frontTargetGeneration: null, frontTargetRevision: null, oldRunning: false };
    for (const plan of [decide(record(STEP, "retargeted"), seen({ frontTargetGeneration: 2, frontTargetRevision: 2 })),
      decide(record(STEP), seen({ oldRunning: false })), decide(record(FIRST, "reserved", null), seen(gap))]) {
      expect(plan.serving).toBe("none");
      expect(plan.actions).toEqual([]);
      expect(plan.failure).toMatch(/^[^\n]+$/);
    }
  });

  it("refuses a retargeted record whose front holds the old revision at or below the retarget's generation", async () => {
    const decide = await decideFront();
    expect(() => decide(record(STEP, "retargeted"), seen({ frontTargetGeneration: 2, frontTargetRevision: 1 }))).toThrow(LocalDeployError);
    expect(() => decide(record(STEP, "retargeted"), seen({ frontTargetGeneration: 3, frontTargetRevision: 1 }))).not.toThrow();
  });
});

describe("reconciling a pending cutover with a front", () => {
  const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
  const NAME = "front-reconcile-fixture";
  let root: string;
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const OLD = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
  const REQUEST = { operationId: "front-one", runtime: { ...OLD, revision: 2, runtimeId: "new-runtime", incarnation: "new-boot" }, expectedAdmissionGeneration: 7 };
  /** A record with a front exactly when the reservation carries a front target. */
  async function pending(front: typeof STEP | undefined): Promise<number> {
    await mkdir(SCRATCH, { recursive: true });
    root = await mkdtemp(path.join(SCRATCH, "front-reconcile-"));
    writeLocalRecord(root, { schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080, volume: "fixture-data", studio: true, current: 1,
      revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }],
      managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001", receipt: { phase: "active", operationId: "bootstrap", runtime: OLD, committedAdmissionGeneration: 7 } },
      ...(front === undefined ? {} : { front: { containerId: "c".repeat(64), network: localNames("fixture", NAME).network, generation: 1, targetRevision: 1 } }) } as LocalDeploymentRecord, 0);
    (reservePendingCutover as unknown as (...args: unknown[]) => void)(root, NAME, readLocalRecord(root, NAME)!.generation, REQUEST, "b".repeat(64), "http://127.0.0.1:19002", 18081, front);
    return readLocalRecord(root, NAME)!.generation!;
  }
  type Settling = { phase: string; frontPlan?: Plan; settleFront?: (front: { containerId: string; generation: number; targetRevision: number } | undefined) => void };
  const gone = async () => { throw new Error("candidate gone"); };
  const transport = (extra: Record<string, unknown> = {}) => {
    const rec = () => readLocalRecord(root, NAME)!.pendingCutover!;
    return { candidate: async () => ({ phase: "active", operationId: rec().operationId, runtime: rec().runtime, committedAdmissionGeneration: 8 }),
      compensate: async () => { throw new Error("unused"); }, ...extra } as never;
  };

  it("hands the plan for the observed front state to the caller beside the activation outcome", async () => {
    const generation = await pending(STEP);
    const observeFront = async () => seen({});
    const outcome = await reconcilePendingCutover(root, NAME, generation, "", undefined, transport({ observeFront })) as unknown as { phase: string; frontPlan?: Plan };
    expect(outcome.phase).toBe("active");
    expect(outcome.frontPlan).toEqual((await decideFront())(readLocalRecord(root, NAME), seen({}), { authority: "candidate" }));
  });

  it("without an observation function it reports no front, so an activated candidate has no healthy target and the plan is one failure line", async () => {
    const generation = await pending(STEP);
    const outcome = await reconcilePendingCutover(root, NAME, generation, "", undefined, transport()) as unknown as { phase: string; frontPlan?: Plan };
    expect(outcome.phase).toBe("active");
    expect(outcome.frontPlan?.actions).toEqual([]);
    expect(outcome.frontPlan?.failure).toMatch(/^[^\n]+$/);
  });

  it("an active outcome plans for the candidate even when the front was observed still pointing at the old boot", async () => {
    const generation = await pending(STEP);
    const outcome = await reconcilePendingCutover(root, NAME, generation, "", undefined, transport({ observeFront: async () => seen({}) })) as unknown as { phase: string; frontPlan?: Plan };
    expect(outcome.phase).toBe("active");
    expect(outcome.frontPlan?.serving).toBe("new");
  });

  it("a record without front fields behaves exactly as before: no plan, no observation", async () => {
    const generation = await pending(undefined);
    let asked = 0;
    const outcome = await reconcilePendingCutover(root, NAME, generation, "", undefined, transport({ observeFront: async () => { asked += 1; return seen({}); } }));
    expect(Object.keys(outcome).sort()).toEqual(["phase", "receipt"]);
    expect(asked).toBe(0);
  });

  it("restored after a retarget, then a crash before the plan runs: the next reconcile still produces the plan", async () => {
    const reserved = await pending(STEP);
    markFrontRetargeted(root, NAME, reserved, REQUEST);
    const generation = reserved + 1, managed = readLocalRecord(root, NAME)!.managed!;
    const observeFront = async () => seen({ frontTargetGeneration: 2, frontTargetRevision: 2, candidateRunning: false, candidateHealthy: false });
    const dead = transport({ candidate: gone, previousState: async () => managed.receipt, retire: async () => true, observeFront });
    const plan = { serving: "old", actions: [{ action: "retarget-front", generation: 3, revision: 1 }, { action: "settle-record", serving: "old", frontGeneration: 3, frontRevision: 1 }] };
    const first = await reconcilePendingCutover(root, NAME, generation, "", "b".repeat(64), dead) as unknown as Settling;
    expect(first.phase).toBe("restored");
    expect(first.frontPlan).toEqual(plan);
    expect(readLocalRecord(root, NAME)!.pendingCutover).toBeDefined();
    // The deployer dies here, before any action of the plan ran: the reservation still names the cutover, so the next reconcile decides again.
    const again = await reconcilePendingCutover(root, NAME, generation, "", "b".repeat(64), dead) as unknown as Settling;
    expect(again.phase).toBe("restored");
    expect(again.frontPlan).toEqual(plan);
    again.settleFront!({ containerId: "c".repeat(64), generation: 3, targetRevision: 1 });
    const settled = readLocalRecord(root, NAME)!;
    expect(settled.pendingCutover).toBeUndefined();
    expect(settled.front).toMatchObject({ generation: 3, targetRevision: 1 });
    expect(settled.managed).toEqual(managed);
  });

  it("a retarget write that failed, with the candidate dead: the compensated reservation holds until the old front target is settled", async () => {
    const generation = await pending(STEP);
    const compensate = async (compensation: { operationId: string; runtime: unknown; expectedAdmissionGeneration: number }) =>
      ({ phase: "active", operationId: compensation.operationId, runtime: compensation.runtime, committedAdmissionGeneration: compensation.expectedAdmissionGeneration + 1 });
    const observeFront = async () => seen({ candidateRunning: false, candidateHealthy: false });
    const outcome = await reconcilePendingCutover(root, NAME, generation, "", "b".repeat(64),
      transport({ candidate: gone, compensate, retire: async () => true, observeFront })) as unknown as Settling;
    expect(outcome.phase).toBe("restored");
    expect(outcome.frontPlan).toEqual({ serving: "old", actions: [{ action: "settle-record", serving: "old", frontGeneration: 1, frontRevision: 1 }] });
    expect(readLocalRecord(root, NAME)!.pendingCutover).toBeDefined();
    outcome.settleFront!({ containerId: "c".repeat(64), generation: 1, targetRevision: 1 });
    const settled = readLocalRecord(root, NAME)!;
    expect(settled.pendingCutover).toBeUndefined();
    expect(settled.front).toMatchObject({ generation: 1, targetRevision: 1 });
    expect(settled.managed!.receipt).toMatchObject({ operationId: REQUEST.operationId, runtime: OLD, committedAdmissionGeneration: 9 });
  });

  it("a prepared candidate observed unhealthy under a front is not activated", async () => {
    const generation = await pending(STEP);
    const calls: string[] = [];
    const candidate = async (action: string) => { calls.push(action); return { phase: "prepared" }; };
    const outcome = await reconcilePendingCutover(root, NAME, generation, "", undefined, transport({ candidate, observeFront: async () => seen({ candidateHealthy: false }) }));
    expect(outcome.phase).toBe("unknown");
    expect(calls).toEqual(["state"]);
    expect(readLocalRecord(root, NAME)!.pendingCutover).toBeDefined();
  });
});
