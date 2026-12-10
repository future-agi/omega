import { mkdtemp, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileWorkflowRunStore, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import {
  releaseGraphCheckpointReservation,
  reserveGraphCheckpoint
} from "./checkpoint-reservations.js";
import { createOmegaGraphWorkflowRuntimeHandler, releaseOmegaGraphWorkflowCheckpointReservation } from "./index.js";

const workflow: AgentWorkflow = {
  id: "reservation-flow",
  name: "Reservation Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-final", source: "input", target: "final" }]
};

async function withStore(
  body: (store: WorkflowRunStore, runId: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-reservations-"));
  try {
    const store = new FileWorkflowRunStore(path.join(dir, "runs.json"));
    const saved = await store.save({
      workflow,
      input: { input: "x" },
      run: { id: "run-1", workflowId: "reservation-flow", traceId: "trace-1", status: "waiting", steps: [], checkpoints: [] } as never,
      streamEvents: [],
      metadata: {}
    } as never);
    await body(store, saved.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readNone = () => [] as string[];

async function plant(
  store: WorkflowRunStore,
  runId: string,
  checkpointId: string,
  owner: Record<string, unknown>,
  reservedAt: string = new Date().toISOString()
): Promise<void> {
  await store.saveIf!(runId, (current) => current === undefined ? undefined : {
    workflow: current.workflow,
    input: current.input,
    run: current.run,
    streamEvents: current.streamEvents,
    createdAt: current.createdAt,
    metadata: {
      ...(current.metadata ?? {}),
      graphCheckpointResumes: { [checkpointId]: { invocationId: "planted", reservedAt, owner } }
    }
  });
}

describe("graph checkpoint reservations", () => {
  it("takes over a reservation whose owner is a dead pid on this host", async () => {
    await withStore(async (store, runId) => {
      await plant(store, runId, "cp-1", { pid: 2 ** 22 + 12345, hostname: hostname(), instanceId: "gone" });
      const result = await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone);
      expect(result.reserved).toBe(true);
    });
  });

  it("holds a reservation from another host until it is explicitly released", async () => {
    await withStore(async (store, runId) => {
      await plant(store, runId, "cp-1", { pid: 1, hostname: `${hostname()}-other`, instanceId: "remote" });
      const held = await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone);
      expect(held).toMatchObject({ reserved: false, holder: { invocationId: "planted" } });
      expect(await releaseOmegaGraphWorkflowCheckpointReservation(store, runId, "cp-1")).toBe(true);
      expect((await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone)).reserved).toBe(true);
    });
  });

  it("holds a reservation made by this instance", async () => {
    await withStore(async (store, runId) => {
      expect((await reserveGraphCheckpoint(store, runId, "cp-1", "inv-1", readNone)).reserved).toBe(true);
      expect(await reserveGraphCheckpoint(store, runId, "cp-1", "inv-2", readNone)).toMatchObject({
        reserved: false,
        holder: { invocationId: "inv-1" }
      });
    });
  });

  it("keeps the entry when the releasing invocation does not match", async () => {
    await withStore(async (store, runId) => {
      await reserveGraphCheckpoint(store, runId, "cp-1", "inv-1", readNone);
      expect(await releaseGraphCheckpointReservation(store, runId, "cp-1", "inv-other")).toBe(false);
      expect((await reserveGraphCheckpoint(store, runId, "cp-1", "inv-2", readNone)).reserved).toBe(false);
      expect(await releaseGraphCheckpointReservation(store, runId, "cp-1", "inv-1")).toBe(true);
      expect((await reserveGraphCheckpoint(store, runId, "cp-1", "inv-2", readNone)).reserved).toBe(true);
    });
  });

  it("reads decisions inside the reservation, seeing an approval saved just before", async () => {
    await withStore(async (store, runId) => {
      await store.saveIf!(runId, (current) => current === undefined ? undefined : {
        workflow: current.workflow, input: current.input, run: current.run,
        streamEvents: current.streamEvents, createdAt: current.createdAt,
        metadata: { ...(current.metadata ?? {}), approvalDecisions: ["decided"] }
      });
      const result = await reserveGraphCheckpoint(
        store, runId, "cp-1", "inv-1",
        (current) => (current.metadata?.approvalDecisions ?? []) as unknown[]
      );
      expect(result).toEqual({ reserved: true, decisions: ["decided"] });
    });
  });

  describe("age-based expiry (opt-in)", () => {
    const HOUR = 3_600_000;
    const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
    const otherHost = (instanceId = "remote") => ({ pid: 1, hostname: `${hostname()}-other`, instanceId });

    it("takes over a reservation from another boot older than the age", async () => {
      await withStore(async (store, runId) => {
        await plant(store, runId, "cp-1", otherHost(), ago(25 * HOUR));
        const result = await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone, { maxAgeMs: 24 * HOUR });
        expect(result.reserved).toBe(true);
      });
    });

    it("takes over a reservation from a live process of another boot on this host when it is older than the age", async () => {
      await withStore(async (store, runId) => {
        await plant(store, runId, "cp-1", { pid: 1, hostname: hostname(), instanceId: "previous-boot" }, ago(2 * HOUR));
        const result = await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone, { maxAgeMs: HOUR });
        expect(result.reserved).toBe(true);
      });
    });

    it("keeps a reservation from another boot that is younger than the age", async () => {
      await withStore(async (store, runId) => {
        await plant(store, runId, "cp-1", otherHost(), ago(HOUR));
        const result = await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone, { maxAgeMs: 24 * HOUR });
        expect(result).toMatchObject({ reserved: false, holder: { invocationId: "planted" } });
      });
    });

    it("never takes a reservation held by the current boot, whatever its age", async () => {
      await withStore(async (store, runId) => {
        expect((await reserveGraphCheckpoint(store, runId, "cp-1", "inv-1", readNone)).reserved).toBe(true);
        await store.saveIf!(runId, (current) => {
          if (current === undefined) return undefined;
          const resumes = (current.metadata as { graphCheckpointResumes: Record<string, Record<string, unknown>> }).graphCheckpointResumes;
          return {
            workflow: current.workflow, input: current.input, run: current.run,
            streamEvents: current.streamEvents, createdAt: current.createdAt,
            metadata: { ...(current.metadata ?? {}), graphCheckpointResumes: { "cp-1": { ...resumes["cp-1"], reservedAt: ago(1000 * HOUR) } } }
          };
        });
        expect(await reserveGraphCheckpoint(store, runId, "cp-1", "inv-2", readNone, { maxAgeMs: 1 })).toMatchObject({
          reserved: false,
          holder: { invocationId: "inv-1" }
        });
      });
    });

    it("does not expire a reservation when no age is given", async () => {
      await withStore(async (store, runId) => {
        await plant(store, runId, "cp-1", otherHost(), ago(10_000 * HOUR));
        expect((await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone)).reserved).toBe(false);
      });
    });

    it("lets exactly one of two racing providers take over an expired reservation", async () => {
      await withStore(async (store, runId) => {
        await plant(store, runId, "cp-1", otherHost(), ago(48 * HOUR));
        const results = await Promise.all(
          ["inv-a", "inv-b", "inv-c", "inv-d"].map((id) => reserveGraphCheckpoint(store, runId, "cp-1", id, readNone, { maxAgeMs: 24 * HOUR }))
        );
        expect(results.filter((result) => result.reserved)).toHaveLength(1);
      });
    });

    it("records the takeover with the old holder's identity", async () => {
      await withStore(async (store, runId) => {
        const reservedAt = ago(30 * HOUR);
        await plant(store, runId, "cp-1", otherHost("old-boot"), reservedAt);
        const result = await reserveGraphCheckpoint(store, runId, "cp-1", "inv-new", readNone, { maxAgeMs: 24 * HOUR });
        expect(result).toMatchObject({
          reserved: true,
          tookOver: { invocationId: "planted", reservedAt, owner: { instanceId: "old-boot", pid: 1 } }
        });
        const stored = (await store.get(runId))!.metadata as { graphCheckpointResumes: Record<string, Record<string, unknown>> };
        expect(stored.graphCheckpointResumes["cp-1"]).toMatchObject({
          invocationId: "inv-new",
          tookOver: { invocationId: "planted", reservedAt, owner: { instanceId: "old-boot" } }
        });
      });
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number])(
      "throws a TypeError at construction for checkpointReservationMaxAgeMs %s",
      (value) => {
        expect(() => createOmegaGraphWorkflowRuntimeHandler({ workflow, checkpointReservationMaxAgeMs: value })).toThrow(TypeError);
      }
    );

    it("accepts a positive finite checkpointReservationMaxAgeMs at construction", () => {
      expect(() => createOmegaGraphWorkflowRuntimeHandler({ workflow, checkpointReservationMaxAgeMs: 24 * HOUR })).not.toThrow();
    });
  });
});
