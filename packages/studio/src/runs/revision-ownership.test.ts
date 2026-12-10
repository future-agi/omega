// Row41 design-stage test SOURCE; not executed when authored.
// Real SQLite connections, no server/container, provider, fake ownership implementation or sleeps.
// RED behavior cases specify a proposed extension to the existing owner contract. Equal PIDs below
// are fixture data, NOT evidence of Docker PID namespaces or a reproduced live-owner recovery failure.
// RED presence cases deliberately check absent APIs through existing objects so missing exports do not
// break collection. Their success alone would NOT prove candidate isolation or lease/generation fencing.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioRunOwnershipLost, type StudioRunOwner, type StudioRunStart } from "./run-index.js";

/** Proposed persisted identity, not a product implementation or a claim that leases already exist. */
interface RevisionRunOwner extends StudioRunOwner {
  readonly runtime: {
    readonly deploymentId: string;
    readonly revision: number;
    readonly runtimeId: string;
    readonly incarnation: string;
  };
}

const AT = "2026-11-15T00:00:00.000Z";
const NEXT = "2026-11-15T00:00:01.000Z";
const workflow: AgentWorkflow = { id: "revision-flow", name: "Revision flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const checkpoint = (id: string): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep: 0, createdAt: AT,
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {}
});
const start = (id: string): StudioRunStart => ({
  id, workflowId: workflow.id, traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: `execution-${id}`,
  createdAt: AT, startedAt: AT, workflow, input: { input: "fixture" }, steps: [], checkpoints: [checkpoint("c0")]
});
const owner = (revision: number, incarnation: string, attempt: string): RevisionRunOwner => ({
  pid: process.pid, server: `server-${revision}`, attempt,
  runtime: { deploymentId: "deployment-fixture", revision, runtimeId: `container-fixture-${revision}`, incarnation }
});
const progress = (id: string) => ({ steps: [], checkpoints: [checkpoint(id)], at: NEXT });

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function pair(): Promise<{ first: StudioDevStore; second: StudioDevStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-ownership-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const first = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  stores.push(first);
  const second = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  stores.push(second);
  return { first, second };
}

// These are low-level owner-contract tests. Neither connection is an activated deployment runtime.
// Supplying the proposed metadata to today's structural StudioRunOwner parameter does not implement it.
describe("revision ownership contract", () => {
  it("RED behavior: persists revision runtime identity across two connections despite equal PIDs", async () => {
    const { first, second } = await pair();
    const old = owner(1, "boot-old", "attempt-old");
    const next = owner(2, "boot-next", "attempt-next");
    expect(old.pid).toBe(next.pid);
    first.index.start(start("old-run"), old);
    second.index.start(start("next-run"), next);

    // Inspect through the OTHER connection: no test-owned map can satisfy durable identity.
    expect(second.index.get("old-run")?.owner).toEqual(old);
    expect(first.index.get("next-run")?.owner).toEqual(next);
  });

  it("RED behavior: rejects checkpoint writes from a different incarnation with the same attempt token", async () => {
    const { first, second } = await pair();
    const original = owner(1, "boot-original", "attempt-one");
    first.index.start(start("run"), original);
    const restarted: RevisionRunOwner = { ...original, runtime: { ...original.runtime, incarnation: "boot-restarted" } };

    // A restart must not inherit an attempt solely by reusing its PID/server/token. This is an exact
    // sequential interleaving on real connections, not simultaneous processes or an expired-lease test.
    expect(() => second.index.checkpoint("run", restarted, progress("wrong-boot"))).toThrow(StudioRunOwnershipLost);
    expect(first.index.get("run")?.lastCheckpointId).toBe("c0");
    first.index.checkpoint("run", original, progress("owner-progress"));
    expect(second.index.get("run")?.lastCheckpointId).toBe("owner-progress");
  });

  it("RED presence: exposes separate admission-generation and existing-attempt write gates", async () => {
    const { first } = await pair();
    // Proposed StudioDevStore.revisionOwnership. These synchronous gates must verify authority inside
    // the SAME SQLite transaction as their callback. A function-presence check proves none of that.
    expect(Reflect.get(first, "revisionOwnership"), "Missing revisionOwnership contract; see stateful-revision-switch-design.md")
      .toMatchObject({ withAdmission: expect.any(Function), withAttempt: expect.any(Function) });
  });

  it("RED presence: exposes a candidate store opener without schema setup or startup recovery", () => {
    // Proposed openCandidate({ location }): read-only existing-schema view. Normal open() runs schema
    // setup, and normal server startup recovers runs/queues; neither is candidate readiness isolation.
    expect(Reflect.get(StudioDevStore, "openCandidate"), "Missing read-only candidate store contract").toBeTypeOf("function");
  });

  it("CONTROL: independent attempt owners can append and settle through separate connections", async () => {
    const { first, second } = await pair();
    // Legacy owners intentionally omit proposed runtime metadata. This preserves the existing contract,
    // not a claim that old/new revisions have already crossed a deployment activation boundary.
    const a: StudioRunOwner = { pid: process.pid, server: "a", attempt: "attempt-a" };
    const b: StudioRunOwner = { pid: process.pid, server: "b", attempt: "attempt-b" };
    first.index.start(start("a"), a);
    second.index.start(start("b"), b);
    expect(first.events.append("a", a.attempt, { kind: "fixture.started" })).toBe(1);
    expect(second.events.append("b", b.attempt, { kind: "fixture.started" })).toBe(1);
    first.index.checkpoint("a", a, progress("a-checkpoint"));
    second.index.checkpoint("b", b, progress("b-checkpoint"));
    first.index.settle("a", a, "succeeded", progress("a-final"));
    expect(second.index.get("a")?.status).toBe("succeeded");
    expect(second.events.append("b", b.attempt, { kind: "fixture.finished" })).toBe(2);
    second.index.settle("b", b, "succeeded", progress("b-final"));
    expect(first.index.get("b")?.status).toBe("succeeded");
    expect(second.notices.forRun("a")).toHaveLength(1);
    expect(first.notices.forRun("b")).toHaveLength(1);
    expect(JSON.parse(second.notices.forRun("a")[0]!.body).run.revision).toBe(1);
    expect(JSON.parse(first.notices.forRun("b")[0]!.body).run.revision).toBe(2);
  });

  it("CONTROL: stale Continue snapshots admit one attempt and fence the loser", async () => {
    const { first, second } = await pair();
    const prior: StudioRunOwner = { pid: process.pid, server: "prior", attempt: "prior-attempt" };
    const winner: StudioRunOwner = { pid: process.pid, server: "winner", attempt: "winner-attempt" };
    const loser: StudioRunOwner = { pid: process.pid, server: "loser", attempt: "loser-attempt" };
    first.index.start(start("run"), prior);
    expect(first.index.interrupt("run", prior.attempt, NEXT)).toBe(true);
    // Both callers read before either claims. Synchronous claim calls below fix the winner exactly.
    const seenByFirst = first.index.get("run")!;
    const seenBySecond = second.index.get("run")!;
    expect(seenByFirst.lastCheckpointId).toBe("c0");
    expect(seenBySecond.lastCheckpointId).toBe("c0");
    expect(first.index.claim("run", winner, { from: ["interrupted"], lastCheckpointId: seenByFirst.lastCheckpointId!, at: NEXT })).toBe(true);
    expect(second.index.claim("run", loser, { from: ["interrupted"], lastCheckpointId: seenBySecond.lastCheckpointId!, at: NEXT })).toBe(false);
    expect(second.index.endGone("run", prior.attempt, NEXT)).toBeUndefined();
    expect(() => second.index.checkpoint("run", prior, progress("stale"))).toThrow(StudioRunOwnershipLost);
    expect(() => second.events.append("run", loser.attempt, { kind: "fixture.stale" })).toThrow(StudioRunOwnershipLost);
    first.index.checkpoint("run", winner, progress("winner-checkpoint"));
    expect(first.events.append("run", winner.attempt, { kind: "fixture.winner" })).toBe(1);
    expect(second.index.get("run")).toMatchObject({ status: "running", attempt: 2, owner: winner, lastCheckpointId: "winner-checkpoint" });
    expect(second.events.list("run")).toEqual([{ seq: 1, event: { kind: "fixture.winner" } }]);
    expect(second.notices.forRun("run")).toHaveLength(1);
  });
});
