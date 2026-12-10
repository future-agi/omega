/**
 * Tests for the RECEPTIONIST - the placement plane (PRD Addendum A.5): the serving-node registry,
 * pure placement scoring, and the reconciler that drives `state` toward `desiredState`.
 *
 * Proof obligations:
 *
 *   - The registry contract holds on BOTH backends: heartbeat/staleness/draining on SQLite, and on
 *     a LIVE Postgres 16 container through the SAME query-client seam the tenant-lease plane uses -
 *     including one shared database serving leases AND the registry. Skips LOUDLY without Docker.
 *   - Placement is a score, not a pick: template locality beats emptier-but-cold nodes; region
 *     mismatch is a penalty; draining/stale/full nodes are refused WITH REASONS; ties are
 *     deterministic.
 *   - End-to-end: 3 registered nodes, 10 tenants placed via selectNode - the distribution respects
 *     capacity and every decision (and the final refusal) is explainable.
 *   - The reconciler drives stuck records to `terminated` through the REAL pool and a counting
 *     driver, never touches a healthy bound machine, spares an in-flight provision (timer safety),
 *     and is idempotent.
 *
 * The Postgres container this file creates is labelled `omega.multinode.demo=1` plus a unique
 * per-run label, and cleanup is filtered by THAT label - it never touches a container it did not
 * create.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { postgresStartupFailure } from "../test/postgres-startup-diagnostics.js";

import {
  MachineError,
  OMEGA_MACHINE_PROTOCOL,
  OMEGA_NODE_REGISTRY_PROTOCOL,
  REGION_MATCH_WEIGHT,
  TEMPLATE_LOCALITY_WEIGHT,
  createMachineJsonlStore,
  createMachineReconciler,
  createNodeRegistryPostgresStore,
  createNodeRegistrySqliteStore,
  createWarmMachinePool,
  selectNode,
  type MachineDriver,
  type MachineRecord,
  type NodeHeartbeatInput,
  type NodeRegistryStore,
  type ServingNodeRecord
} from "./harness-os-machine.js";
import {
  createTenantLeasePostgresStore,
  parseRows,
  renderSql,
  type TenantLeasePostgresQueryClient
} from "./harness-os-tenant-lease.js";

const T0 = 1_800_000_000_000;

function beat(nodeId: string, nowMs: number, overrides: Partial<NodeHeartbeatInput> = {}): NodeHeartbeatInput {
  return {
    nodeId,
    region: "us-east",
    capacity: 4,
    activeTenants: 0,
    cachedTemplates: [],
    endpoint: `http://${nodeId}.internal:8080`,
    nowMs,
    ...overrides
  };
}

/**
 * The registry contract, executed against ONE freshly-opened backend. Both backends run this same
 * function, so "two backends honour one interface" is executed rather than asserted.
 */
function runRegistryContract(store: NodeRegistryStore): void {
  // Register: full-fidelity round trip.
  const registered = store.registerNode(
    beat("node-a", T0, { activeTenants: 1, cachedTemplates: ["tpl-a", "tpl-b"] })
  );
  expect(registered.protocol).toBe(OMEGA_NODE_REGISTRY_PROTOCOL);
  expect(registered.nodeId).toBe("node-a");
  expect(registered.region).toBe("us-east");
  expect(registered.capacity).toBe(4);
  expect(registered.activeTenants).toBe(1);
  expect(registered.cachedTemplates).toEqual(["tpl-a", "tpl-b"]);
  expect(registered.endpoint).toBe("http://node-a.internal:8080");
  expect(registered.draining).toBe(false);
  expect(registered.registeredAtMs).toBe(T0);
  expect(registered.heartbeatAtMs).toBe(T0);

  // Heartbeat: updates load and liveness, preserves registration time.
  const beaten = store.heartbeat(beat("node-a", T0 + 10_000, { activeTenants: 2, cachedTemplates: ["tpl-a"] }));
  expect(beaten.activeTenants).toBe(2);
  expect(beaten.cachedTemplates).toEqual(["tpl-a"]);
  expect(beaten.heartbeatAtMs).toBe(T0 + 10_000);
  expect(beaten.registeredAtMs).toBe(T0);

  // Draining SURVIVES a heartbeat: proving liveness must not un-drain a node being emptied.
  expect(store.markDraining("node-a").draining).toBe(true);
  const drainedBeat = store.heartbeat(beat("node-a", T0 + 20_000, { activeTenants: 2 }));
  expect(drainedBeat.draining).toBe(true);
  expect(drainedBeat.heartbeatAtMs).toBe(T0 + 20_000);

  // A heartbeat from a node the registry never saw AUTO-REGISTERS it (relearn the fleet from traffic).
  const autoRegistered = store.heartbeat(beat("node-b", T0));
  expect(autoRegistered.draining).toBe(false);
  expect(autoRegistered.registeredAtMs).toBe(T0);

  // Staleness: node-b's heartbeat (T0) is 30s old at T0+30s - NOT alive within a 15s window.
  const alive = store.listAlive(15_000, T0 + 30_000);
  expect(alive.map((record) => record.nodeId)).toEqual(["node-a"]);
  // Boundary: a heartbeat EXACTLY staleAfterMs old is still alive.
  expect(store.listAlive(10_000, T0 + 30_000).map((record) => record.nodeId)).toEqual(["node-a"]);
  expect(store.listAlive(9_999, T0 + 30_000)).toHaveLength(0);
  // listAll still names the stale node, sorted deterministically.
  expect(store.listAll().map((record) => record.nodeId)).toEqual(["node-a", "node-b"]);

  // markDraining on an unregistered node is a TYPED refusal.
  let refusal: MachineError | undefined;
  try {
    store.markDraining("ghost");
  } catch (error) {
    refusal = error as MachineError;
  }
  expect(refusal).toBeInstanceOf(MachineError);
  expect(refusal?.code).toBe("unknown_node");

  // An explicit RE-REGISTER is a redeploy announcing itself: draining resets, registration restamps.
  const reRegistered = store.registerNode(beat("node-a", T0 + 40_000));
  expect(reRegistered.draining).toBe(false);
  expect(reRegistered.registeredAtMs).toBe(T0 + 40_000);
  // And markDraining(false) is the explicit un-drain path.
  store.markDraining("node-a", true);
  expect(store.markDraining("node-a", false).draining).toBe(false);

  // Validation refuses garbage before it reaches a backend.
  expect(() => store.registerNode(beat("node-c", T0, { endpoint: "has a space" }))).toThrowError(MachineError);
  expect(() => store.registerNode(beat("node-c", T0, { capacity: -1 }))).toThrowError(MachineError);
  expect(() => store.registerNode(beat("node-c", -5))).toThrowError(MachineError);
}

describe("node registry: SQLite backend", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "omega-node-registry-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("honours the registry contract on a real file", () => {
    const store = createNodeRegistrySqliteStore({ databasePath: path.join(dir, "nodes.db") });
    try {
      runRegistryContract(store);
    } finally {
      store.close?.();
    }
  });

  it("persists across a close and reopen - a registry is durable, not a cache", () => {
    const databasePath = path.join(dir, "nodes.db");
    const first = createNodeRegistrySqliteStore({ databasePath });
    first.registerNode(beat("node-a", T0, { cachedTemplates: ["tpl-a"] }));
    first.markDraining("node-a");
    first.close?.();

    const second = createNodeRegistrySqliteStore({ databasePath });
    try {
      const records = second.listAll();
      expect(records).toHaveLength(1);
      expect(records[0]?.nodeId).toBe("node-a");
      expect(records[0]?.draining).toBe(true);
      expect(records[0]?.cachedTemplates).toEqual(["tpl-a"]);
    } finally {
      second.close?.();
    }
  });

  it("refuses verbs after close, loudly", () => {
    const store = createNodeRegistrySqliteStore({ databasePath: ":memory:" });
    store.registerNode(beat("node-a", T0));
    store.close?.();
    let refusal: MachineError | undefined;
    try {
      store.listAll();
    } catch (error) {
      refusal = error as MachineError;
    }
    expect(refusal?.code).toBe("store_unavailable");
  });
});

// --------------------------------------------------------------------------------------------
// LIVE Postgres: the backend that spans hosts, through the SAME seam the tenant-lease plane uses.
// --------------------------------------------------------------------------------------------

const PG_IMAGE = "postgres:16";
const RUN_NONCE = randomBytes(6).toString("hex");
const PG_CONTAINER = `omega-node-registry-test-${RUN_NONCE}`;
const PG_DB = "omega_registry_test";
const PG_READY_TIMEOUT_MS = 90_000;

function dockerAvailable(): boolean {
  if (process.env["OMEGA_MACHINE_REGISTRY_PG_TEST"] === "0") {
    return false;
  }
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000
    });
    return true;
  } catch {
    return false;
  }
}

/** Reach psql INSIDE the container, so the host needs no Postgres client installed. */
function containerPsqlClient(): TenantLeasePostgresQueryClient {
  return {
    query(sql, params = []) {
      const rendered = renderSql(sql, params);
      const isDdl = /^\s*(BEGIN|CREATE|DROP|ALTER)\b/i.test(sql);
      const statement = isDdl
        ? rendered
        : `WITH q AS (${rendered.trim().replace(/;\s*$/u, "")}) ` +
          `SELECT coalesce(json_agg(row_to_json(q)), '[]'::json)::text FROM q`;
      let output: string;
      try {
        output = execFileSync(
          "docker",
          [
            "exec",
            "-i",
            PG_CONTAINER,
            "psql",
            "--no-psqlrc",
            "-v",
            "ON_ERROR_STOP=1",
            "--tuples-only",
            "--no-align",
            "-U",
            "postgres",
            "-d",
            PG_DB,
            "-c",
            statement
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50 * 1024 * 1024 }
        );
      } catch (error) {
        throw new Error(`live postgres query failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return isDdl ? [] : parseRows(output);
    }
  };
}

const pgEnabled = dockerAvailable();
let pgBooted = false;
let pgBootFailure: string | undefined;

describe.skipIf(!pgEnabled)("node registry: LIVE Postgres, shared with the lease plane", () => {
  beforeAll(() => {
    let lastReadinessError: unknown;
    try {
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          PG_CONTAINER,
          "--label",
          "omega.multinode.demo=1",
          "--label",
          `omega.multinode.run=${RUN_NONCE}`,
          "-e",
          "POSTGRES_PASSWORD=omega-test",
          "-e",
          `POSTGRES_DB=${PG_DB}`,
          PG_IMAGE
        ],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }
      );
      const deadline = Date.now() + PG_READY_TIMEOUT_MS;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          // Same two-phase `postgres:16` boot as harness-os-tenant-lease-multiserver.test.ts: the
          // entrypoint's temporary init server listens on the socket only, so socket `pg_isready`
          // (which also does not check that the database exists) goes green against a server that
          // is about to shut down. Only the final server listens on TCP; and because the workload
          // uses the socket, a real query through it must succeed too.
          execFileSync("docker", ["exec", PG_CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", PG_DB], {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 10_000
          });
          execFileSync(
            "docker",
            ["exec", "-i", PG_CONTAINER, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", PG_DB, "-c", "SELECT 1"],
            { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }
          );
          ready = true;
          break;
        } catch (error) {
          lastReadinessError = error;
          execFileSync("sh", ["-c", "sleep 1"], { stdio: "ignore" });
        }
      }
      if (!ready) {
        throw new Error(`postgres container ${PG_CONTAINER} never became ready within ${PG_READY_TIMEOUT_MS}ms`);
      }
      pgBooted = true;
    } catch (error) {
      pgBootFailure = postgresStartupFailure(PG_CONTAINER, error, lastReadinessError);
    }
  }, 180_000);

  afterAll(() => {
    // Label-scoped removal of anything THIS run created; never a container we did not label.
    try {
      const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.multinode.run=${RUN_NONCE}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000
      })
        .split(/\s+/u)
        .filter((id) => id.length > 0);
      for (const id of ids) {
        execFileSync("docker", ["rm", "-f", "-v", id], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      }
    } catch {
      // Best effort: remove this retained container and its anonymous data volume.
    }
  }, 90_000);

  it("boots a real Postgres for the proof", () => {
    expect(pgBootFailure, `live Postgres boot failed: ${pgBootFailure ?? ""}`).toBeUndefined();
    expect(pgBooted).toBe(true);
  });

  it("honours the SAME registry contract the SQLite backend passes", () => {
    expect(pgBooted).toBe(true);
    const store = createNodeRegistryPostgresStore({
      client: containerPsqlClient(),
      tableName: `nodes_${randomBytes(3).toString("hex")}`
    });
    try {
      runRegistryContract(store);
    } finally {
      store.close?.();
    }
  }, 120_000);

  it("honours the registry contract through the DEFAULT psql bridge (the node-registry bridge's real code)", () => {
    expect(pgBooted).toBe(true);
    // No injected client: `connectionString` + `psqlCommand` run the node-registry module's OWN
    // default bridge (its private createPsqlBridge — DDL passthrough, renderSql reuse, row parsing)
    // end-to-end against the live server, via a wrapper that docker-execs psql inside the container.
    const wrapperDir = mkdtempSync(path.join(os.tmpdir(), "omega-registry-psql-bridge-"));
    const psqlCommand = path.join(wrapperDir, "psql-in-container.sh");
    writeFileSync(psqlCommand, `#!/bin/sh\nexec docker exec -i -e PGPASSWORD ${PG_CONTAINER} psql "$@"\n`, { mode: 0o755 });
    try {
      const store = createNodeRegistryPostgresStore({
        connectionString: `postgresql://postgres:omega-test@127.0.0.1:5432/${PG_DB}`,
        psqlCommand,
        tableName: `nodes_bridge_${randomBytes(3).toString("hex")}`
      });
      try {
        runRegistryContract(store);
      } finally {
        store.close?.();
      }
    } finally {
      rmSync(wrapperDir, { recursive: true, force: true });
    }
  }, 180_000);

  it("shares ONE database with the tenant-lease plane through the same client seam", () => {
    expect(pgBooted).toBe(true);
    const client = containerPsqlClient();
    const suffix = randomBytes(3).toString("hex");
    const leases = createTenantLeasePostgresStore({ client, tablePrefix: `lease_${suffix}` });
    const registry = createNodeRegistryPostgresStore({ client, tableName: `nodes_${suffix}` });
    try {
      // The deployment shape the PRD proves: one Postgres serving leases AND the registry.
      const lease = leases.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: T0, ttlMs: 30_000 });
      expect(lease?.token).toBe(1);
      const node = registry.registerNode(beat("node-a", T0, { cachedTemplates: ["tpl-a"] }));
      expect(node.nodeId).toBe("node-a");
      expect(registry.listAlive(60_000, T0).map((record) => record.nodeId)).toEqual(["node-a"]);
      expect(leases.read("acme")?.ownerId).toBe("node-a");
    } finally {
      leases.close();
      registry.close?.();
    }
  }, 120_000);
});

describe.skipIf(pgEnabled)("node registry: LIVE Postgres (skipped)", () => {
  it("reports loudly that the multi-host backend was NOT proven here", () => {
    // eslint-disable-next-line no-console
    console.warn(
      "[node-registry] Docker unavailable (or OMEGA_MACHINE_REGISTRY_PG_TEST=0): the Postgres registry " +
        "backend was NOT exercised in this run. Only the SQLite backend was proven."
    );
    expect(pgEnabled).toBe(false);
  });
});

// --------------------------------------------------------------------------------------------
// Placement: pure scoring.
// --------------------------------------------------------------------------------------------

function servingNode(overrides: Partial<ServingNodeRecord> & { readonly nodeId: string }): ServingNodeRecord {
  return {
    protocol: OMEGA_NODE_REGISTRY_PROTOCOL,
    region: "us-east",
    capacity: 4,
    activeTenants: 0,
    cachedTemplates: [],
    endpoint: `http://${overrides.nodeId}:8080`,
    draining: false,
    registeredAtMs: T0,
    heartbeatAtMs: T0,
    ...overrides
  };
}

const CTX = { nowMs: T0, staleAfterMs: 30_000 };
const WANT = { templateId: "tpl", region: "us-east" };

describe("placement: pure scoring", () => {
  it("template locality beats an emptier-but-cold node - the term that keeps a warm system warm", () => {
    const warmWrongRegion = servingNode({
      nodeId: "warm",
      region: "us-west",
      cachedTemplates: ["tpl"],
      activeTenants: 3
    });
    const coldRightRegionEmpty = servingNode({ nodeId: "cold", region: "us-east", activeTenants: 0 });
    const decision = selectNode([coldRightRegionEmpty, warmWrongRegion], WANT, CTX);
    expect(decision.selected?.nodeId).toBe("warm");
    const [best, second] = decision.candidates;
    // The breakdown is exact and explainable: 4 + 0 + 0.25 beats 0 + 2 + 1.
    expect(best?.score).toEqual({
      templateLocality: TEMPLATE_LOCALITY_WEIGHT,
      regionMatch: 0,
      leastLoaded: 0.25,
      total: TEMPLATE_LOCALITY_WEIGHT + 0.25
    });
    expect(second?.score.total).toBe(REGION_MATCH_WEIGHT + 1);
  });

  it("region mismatch is a penalty among equally-warm, equally-loaded nodes", () => {
    const near = servingNode({ nodeId: "near", region: "us-east" });
    const far = servingNode({ nodeId: "far", region: "eu-west" });
    const decision = selectNode([far, near], WANT, CTX);
    expect(decision.selected?.nodeId).toBe("near");
    const nearScore = decision.candidates.find((candidate) => candidate.node.nodeId === "near")?.score;
    const farScore = decision.candidates.find((candidate) => candidate.node.nodeId === "far")?.score;
    expect((nearScore?.total ?? 0) - (farScore?.total ?? 0)).toBe(REGION_MATCH_WEIGHT);
  });

  it("stale, draining, full and zero-capacity nodes are refused WITH REASONS", () => {
    const stale = servingNode({ nodeId: "stale", heartbeatAtMs: T0 - 60_000 });
    const draining = servingNode({ nodeId: "draining", draining: true });
    const full = servingNode({ nodeId: "full", activeTenants: 4 });
    const zero = servingNode({ nodeId: "zero", capacity: 0 });
    const decision = selectNode([stale, draining, full, zero], WANT, CTX);
    expect(decision.selected).toBeUndefined();
    const reasonsOf = (nodeId: string): string =>
      decision.candidates.find((candidate) => candidate.node.nodeId === nodeId)?.reasons.join("; ") ?? "";
    expect(reasonsOf("stale")).toContain("stale");
    expect(reasonsOf("draining")).toContain("draining");
    expect(reasonsOf("full")).toContain("at capacity (4/4)");
    expect(reasonsOf("zero")).toContain("zero capacity");
    // The refusal itself is one explainable line naming every node.
    for (const nodeId of ["stale", "draining", "full", "zero"]) {
      expect(decision.explanation).toContain(nodeId);
    }
    // Ineligible candidates never carry a phantom score a caller might rank by.
    for (const candidate of decision.candidates) {
      expect(candidate.eligible).toBe(false);
      expect(candidate.score.total).toBe(0);
    }
  });

  it("ties break deterministically by nodeId - two schedulers pick the SAME node", () => {
    const twinA = servingNode({ nodeId: "twin-a" });
    const twinB = servingNode({ nodeId: "twin-b" });
    for (let round = 0; round < 5; round += 1) {
      expect(selectNode([twinB, twinA], WANT, CTX).selected?.nodeId).toBe("twin-a");
      expect(selectNode([twinA, twinB], WANT, CTX).selected?.nodeId).toBe("twin-a");
    }
  });

  it("an empty registry is its own explanation", () => {
    const decision = selectNode([], WANT, CTX);
    expect(decision.selected).toBeUndefined();
    expect(decision.explanation).toBe("no serving nodes are registered");
  });
});

// --------------------------------------------------------------------------------------------
// End-to-end: registry -> selectNode -> distribution.
// --------------------------------------------------------------------------------------------

describe("placement end-to-end: 3 nodes, 10 tenants", () => {
  it("respects capacity, prefers warmth, and every decision is explainable", () => {
    const registry = createNodeRegistrySqliteStore({ databasePath: ":memory:" });
    try {
      // Capacities sum to exactly 10: 5 + 3 + 2.
      registry.registerNode(beat("n1-big-cold", T0, { capacity: 5, region: "us-east" }));
      registry.registerNode(
        beat("n2-warm", T0, { capacity: 3, region: "us-east", cachedTemplates: ["tpl"] })
      );
      registry.registerNode(beat("n3-far", T0, { capacity: 2, region: "eu-west" }));

      const placedOn: string[] = [];
      for (let tenant = 0; tenant < 10; tenant += 1) {
        const decision = selectNode(registry.listAll(), WANT, { nowMs: T0, staleAfterMs: 60_000 });
        expect(decision.selected, decision.explanation).toBeDefined();
        expect(decision.explanation).toMatch(/^placed on /u);
        // Every candidate in every decision is explainable: eligible means NO reasons, and a
        // passed-over node always says why.
        for (const candidate of decision.candidates) {
          if (candidate.eligible) {
            expect(candidate.reasons).toEqual([]);
          } else {
            expect(candidate.reasons.length).toBeGreaterThan(0);
          }
        }
        const chosen = decision.selected as ServingNodeRecord;
        placedOn.push(chosen.nodeId);
        // The node reports its new load on its next heartbeat.
        registry.heartbeat({
          nodeId: chosen.nodeId,
          region: chosen.region,
          capacity: chosen.capacity,
          activeTenants: chosen.activeTenants + 1,
          cachedTemplates: chosen.cachedTemplates,
          endpoint: chosen.endpoint,
          nowMs: T0
        });
      }

      const counts = placedOn.reduce<Record<string, number>>((acc, nodeId) => {
        acc[nodeId] = (acc[nodeId] ?? 0) + 1;
        return acc;
      }, {});
      // Warmth first: the template-local node fills to ITS capacity before the bigger cold one.
      expect(placedOn.slice(0, 3)).toEqual(["n2-warm", "n2-warm", "n2-warm"]);
      // Distribution respects every capacity, exactly.
      expect(counts).toEqual({ "n2-warm": 3, "n1-big-cold": 5, "n3-far": 2 });
      for (const record of registry.listAll()) {
        expect(record.activeTenants).toBeLessThanOrEqual(record.capacity);
      }

      // The 11th tenant is REFUSED, and the refusal names every node with its reason.
      const eleventh = selectNode(registry.listAll(), WANT, { nowMs: T0, staleAfterMs: 60_000 });
      expect(eleventh.selected).toBeUndefined();
      expect(eleventh.candidates).toHaveLength(3);
      for (const candidate of eleventh.candidates) {
        expect(candidate.eligible).toBe(false);
        expect(candidate.reasons.join("; ")).toContain("at capacity");
      }
      expect(eleventh.explanation).toContain("no eligible node among 3");
    } finally {
      registry.close?.();
    }
  });
});

// --------------------------------------------------------------------------------------------
// Reconciler: drive state toward desiredState through the REAL pool.
// --------------------------------------------------------------------------------------------

describe("reconciler: state -> desiredState through the real pool", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "omega-reconciler-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function countingDriver(): { driver: MachineDriver; terminated: Map<string, number> } {
    const terminated = new Map<string, number>();
    let seq = 0;
    const driver: MachineDriver = {
      kind: "counting",
      isolationClass: "process",
      async provision(request) {
        seq += 1;
        return { machineId: request.machineId, providerRef: `ref-${seq}`, running: true };
      },
      async probe() {
        return { running: true, exists: true };
      },
      async terminate(handle) {
        terminated.set(handle.machineId, (terminated.get(handle.machineId) ?? 0) + 1);
      }
    };
    return { driver, terminated };
  }

  function stuckRecord(
    machineId: string,
    state: MachineRecord["state"],
    overrides: Partial<MachineRecord>,
    nowMs: number
  ): MachineRecord {
    return {
      protocol: OMEGA_MACHINE_PROTOCOL,
      machineId,
      driverKind: "counting",
      isolationClass: "process",
      templateId: "tpl",
      region: "r1",
      state,
      desiredState: "ready",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      ownershipNonce: "recon-test",
      ...overrides
    };
  }

  it("terminates the stuck, spares the healthy and the in-flight, and is idempotent", async () => {
    let now = T0;
    const { driver, terminated } = countingDriver();
    const store = createMachineJsonlStore({ filePath: path.join(dir, "machines.jsonl") });
    const pool = createWarmMachinePool({
      driver,
      store,
      policies: [{ templateId: "tpl", region: "r1", minWarm: 0, maxWarm: 10 }],
      ownershipNonce: "recon-test",
      clock: () => now
    });

    // A HEALTHY BOUND machine: a tenant's live workspace. The reconciler must never reach it.
    const healthy = (await pool.claim("tenant-healthy", { templateId: "tpl", region: "r1" })).record;
    // A bound machine an operator marked for termination: desired says terminated, state says bound.
    const marked = (await pool.claim("tenant-marked", { templateId: "tpl", region: "r1" })).record;
    const markedForTermination: MachineRecord = { ...(store.get(marked.machineId) as MachineRecord), desiredState: "terminated" };
    store.upsert(markedForTermination);
    // A crash orphan: requested 10 minutes ago by a control plane that died.
    store.upsert(stuckRecord("m-stuck-requested", "requested", {}, now - 10 * 60_000));
    // A provision IN FLIGHT right now: 1s old. A timer tick must NOT shoot it.
    store.upsert(stuckRecord("m-in-flight", "provisioning", {}, now - 1_000));
    // A terminate that never completed: crashed after writing `terminating`.
    store.upsert(
      stuckRecord(
        "m-stuck-terminating",
        "terminating",
        { desiredState: "terminated", providerRef: "ref-stuck" },
        now - 60_000
      )
    );

    const reconciler = createMachineReconciler({ store, pool, clock: () => now, orphanedAfterMs: 60_000 });
    const report = await reconciler.reconcile();

    expect(report.skippedOverlap).toBe(false);
    // The sweep drove both desired-terminated records through the pool's own release path.
    const sweptIds = report.actions.map((action) => action.machineId).sort();
    expect(sweptIds).toEqual([marked.machineId, "m-stuck-terminating"].sort());
    for (const action of report.actions) {
      expect(action.outcome).toBe("terminated");
    }
    // The composed reap took the aged orphan - and ONLY the aged one.
    expect(report.reaped).toEqual(["m-stuck-requested"]);

    // Final states: stuck records terminated, in-flight and healthy untouched.
    expect(store.get(marked.machineId)?.state).toBe("terminated");
    expect(store.get("m-stuck-terminating")?.state).toBe("terminated");
    expect(store.get("m-stuck-requested")?.state).toBe("terminated");
    expect(store.get("m-in-flight")?.state).toBe("provisioning");
    expect(store.get(healthy.machineId)?.state).toBe("bound");
    expect(store.get(healthy.machineId)?.tenantId).toBe("tenant-healthy");

    // The driver saw exactly the right terminations - and NEVER the healthy machine.
    expect(terminated.get(healthy.machineId)).toBeUndefined();
    expect(terminated.get(marked.machineId)).toBe(1);
    expect(terminated.get("m-stuck-terminating")).toBe(1);
    // The orphan had no providerRef, so there was nothing on the backend to address.
    expect(terminated.get("m-stuck-requested")).toBeUndefined();

    // IDEMPOTENT: a second pass over the settled store does nothing and touches nothing.
    const second = await reconciler.reconcile();
    expect(second.actions).toEqual([]);
    expect(second.reaped).toEqual([]);
    expect(terminated.get(healthy.machineId)).toBeUndefined();
    expect(store.get(healthy.machineId)?.state).toBe("bound");

    // Time passes: the in-flight record ages past the threshold WITHOUT ever going ready - now it
    // really is an orphan, and the same timer pass collects it.
    now += 5 * 60_000;
    const third = await reconciler.reconcile();
    expect(third.reaped).toEqual(["m-in-flight"]);
    expect(store.get("m-in-flight")?.state).toBe("terminated");

    store.close?.();
  });

  it("refuses overlapping ticks instead of running two concurrent sweeps", async () => {
    const { driver } = countingDriver();
    const store = createMachineJsonlStore({ filePath: path.join(dir, "machines.jsonl") });
    const pool = createWarmMachinePool({
      driver,
      store,
      policies: [{ templateId: "tpl", region: "r1", minWarm: 0, maxWarm: 10 }],
      ownershipNonce: "recon-test",
      clock: () => T0
    });
    const reconciler = createMachineReconciler({ store, pool, clock: () => T0 });
    const [first, second] = await Promise.all([reconciler.reconcile(), reconciler.reconcile()]);
    expect(first.skippedOverlap).toBe(false);
    expect(second.skippedOverlap).toBe(true);
    // Once the first pass finishes, the next tick runs normally again.
    const third = await reconciler.reconcile();
    expect(third.skippedOverlap).toBe(false);
    store.close?.();
  });
});
