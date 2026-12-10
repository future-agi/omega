/**
 * P6: TWO SERVERS, ONE CONTROL PLANE, DISJOINT TENANTS.
 *
 * The previous suites prove the mechanism. This one proves the CLAIM: two servers running at the
 * same time, each with its OWN durable state root, sharing ONE control plane, each serving a
 * disjoint set of tenants - and a request for a tenant the server does not own refused with a typed
 * error a router can act on rather than a silent second writer.
 *
 * It also proves the failover story honestly. A server does not hand over gracefully when it dies;
 * it just stops renewing. So the test stops server A's heartbeat, lets B's clock pass the TTL, and
 * shows B taking over - and A's next write refused even though A never learned it lost anything.
 * That is what "more than one server can run at once" has to survive.
 *
 * Runs against a REAL Postgres when Docker is available (the multi-HOST backend), and against a
 * shared SQLite file otherwise (two writers on one host). It reports which one it proved.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresStartupFailure } from "../test/postgres-startup-diagnostics.js";
import { openSyncPostgresWireClient, type SyncPostgresWireClient } from "../test/postgres-wire-sync-client.js";

import {
  createTenantAdmission,
  createTenantLeaseManager,
  createTenantLeasePostgresStore,
  createTenantLeaseSqliteStore,
  parseRows,
  renderSql,
  TenantLeaseError,
  type TenantAdmission,
  type TenantLeasePostgresQueryClient,
  type TenantLeaseStore
} from "./harness-os-tenant-lease.js";

const TTL_MS = 30_000;
const CONTAINER = `omega-multiserver-test-${randomBytes(6).toString("hex")}`;
const DB = "omega_multiserver";

function dockerAvailable(): boolean {
  if (process.env["OMEGA_TENANT_LEASE_PG_TEST"] === "0") {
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

const usePostgres = dockerAvailable();
let dir: string;
let openStore: () => TenantLeaseStore;
let wire: SyncPostgresWireClient | undefined;

/**
 * The store's client: the wire protocol over TCP to the container's published port, a few
 * milliseconds a statement. Each statement used to be its own `docker exec <container> psql`, and
 * tests timed out under load while every assertion held (see `postgres-wire-sync-client.ts`). One
 * `query()` is still one session running one simple-query message, as with `psql -c`, so the
 * store's multi-statement setup script behaves the same.
 */
function containerTcpClient(connection: SyncPostgresWireClient): TenantLeasePostgresQueryClient {
  return {
    query(sql, params = []) {
      const rendered = renderSql(sql, params);
      const isDdl = /^\s*(BEGIN|CREATE|DROP|ALTER)\b/i.test(sql);
      const statement = isDdl
        ? rendered
        : `WITH q AS (${rendered.trim().replace(/;\s*$/u, "")}) ` +
          `SELECT coalesce(json_agg(row_to_json(q)), '[]'::json)::text FROM q`;
      const output = connection.query(statement);
      return isDdl ? [] : parseRows(output ?? "");
    }
  };
}

/** The host port Docker published for the container's 5432, from `docker port`. */
function publishedPort(): number {
  const mapping = execFileSync("docker", ["port", CONTAINER, "5432/tcp"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000
  });
  const match = /:(\d+)\s*$/mu.exec(mapping);
  if (match === null) {
    throw new Error(`docker port printed no host port for 5432/tcp: ${JSON.stringify(mapping)}`);
  }
  return Number(match[1]);
}

/** One server: its own clock, its own store handle, its own state root. */
interface Server {
  readonly id: string;
  readonly admission: TenantAdmission;
  readonly store: TenantLeaseStore;
  readonly stateRoot: string;
  clock: number;
  stopHeartbeat(): void;
}

const servers: Server[] = [];

function startServer(id: string, startedAtMs: number): Server {
  const store = openStore();
  const stateRoot = mkdtempSync(path.join(dir, `${id}-state-`));
  const server: Server = {
    id,
    store,
    stateRoot,
    clock: startedAtMs,
    admission: undefined as unknown as TenantAdmission,
    stopHeartbeat: () => undefined
  };
  const manager = createTenantLeaseManager({
    store,
    ownerId: id,
    ttlMs: TTL_MS,
    renewIntervalMs: 5_000,
    clock: () => server.clock
  });
  const mutable = server as { admission: TenantAdmission; stopHeartbeat: () => void };
  mutable.admission = createTenantAdmission({ manager });
  // "Dying" is modelled the way it actually happens: the server stops renewing. It does not
  // announce anything, and it does not know it is gone.
  mutable.stopHeartbeat = () => manager.stopHeartbeat();
  servers.push(server);
  return server;
}

describe("P6: two servers, one control plane, disjoint tenants", () => {
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "omega-multiserver-"));
    if (usePostgres) {
      // Published on 127.0.0.1 only, so `trust` auth (no password exchange) is local to this host.
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          CONTAINER,
          "-p",
          "127.0.0.1::5432",
          "-e",
          "POSTGRES_PASSWORD=omega-test",
          "-e",
          "POSTGRES_HOST_AUTH_METHOD=trust",
          "-e",
          `POSTGRES_DB=${DB}`,
          "postgres:16"
        ],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }
      );
      const connection = openSyncPostgresWireClient({
        host: "127.0.0.1",
        port: publishedPort(),
        user: "postgres",
        database: DB,
        timeoutMs: 10_000
      });
      wire = connection;
      const deadline = Date.now() + 90_000;
      for (;;) {
        try {
          // READINESS, NOT LIVENESS. `postgres:16` boots TWICE. The image entrypoint runs `initdb`,
          // starts a TEMPORARY server that listens on the unix socket ONLY (`listen_addresses=''`)
          // to create `POSTGRES_DB`, shuts it down, and only then execs the real server. Measured on
          // this host with a probe container: "database system is ready to accept connections"
          // logged TWICE with a fast shutdown between, and a gate on the temporary server released
          // the suite into `FATAL: the database system is shutting down` and
          // `database "omega_multiserver" does not exist`.
          //
          // Only the FINAL server listens on TCP, and the workload talks over TCP through the
          // published port. So the gate is one real query through the exact client the test uses:
          // it connects only to the final server, and only once `POSTGRES_DB` exists.
          connection.query("SELECT 1");
          break;
        } catch (error) {
          if (Date.now() > deadline) {
            throw new Error(postgresStartupFailure(CONTAINER, "postgres never became ready", error));
          }
          execFileSync("sh", ["-c", "sleep 1"], { stdio: "ignore" });
        }
      }
      const client = containerTcpClient(connection);
      const tablePrefix = `ms_${randomBytes(3).toString("hex")}`;
      openStore = () => createTenantLeasePostgresStore({ client, tablePrefix });
    } else {
      const databasePath = path.join(dir, "control-plane.sqlite");
      openStore = () => createTenantLeaseSqliteStore({ databasePath });
    }
    // eslint-disable-next-line no-console
    console.log(
      `[multiserver] proving against ${usePostgres ? "LIVE POSTGRES (multi-host backend)" : "shared SQLite (single-host, two writers)"}`
    );
  }, 180_000);

  afterAll(() => {
    for (const server of servers) {
      server.stopHeartbeat();
      server.store.close();
    }
    wire?.close();
    if (usePostgres) {
      try {
        execFileSync("docker", ["rm", "-f", "-v", CONTAINER], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      } catch {
        // Best effort: remove this retained container and its anonymous data volume.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  it("each server serves its own tenants and REFUSES the other's, with a routable error", () => {
    const now = 1_900_000_000_000;
    const alpha = startServer("server-alpha", now);
    const beta = startServer("server-beta", now);

    alpha.admission.admit("acme");
    alpha.admission.admit("globex");
    beta.admission.admit("initech");

    expect([...alpha.admission.serving()].sort()).toEqual(["acme", "globex"]);
    expect(beta.admission.serving()).toEqual(["initech"]);

    // The refusal names the current owner, which is what turns a refusal into a redirect instead of
    // a retry loop.
    let refusal: TenantLeaseError | undefined;
    try {
      beta.admission.admit("acme");
    } catch (error) {
      refusal = error as TenantLeaseError;
    }
    expect(refusal?.code).toBe("lease_held");
    expect(refusal?.currentOwnerId).toBe("server-alpha");

    expect(() => alpha.admission.admit("initech")).toThrowError(TenantLeaseError);

    // The property that matters: no tenant is served by both at once.
    const overlap = alpha.admission.serving().filter((tenant) => beta.admission.serving().includes(tenant));
    expect(overlap).toEqual([]);
  });

  it("both servers write durably, to their own tenants, at the same time", () => {
    const now = 1_900_100_000_000;
    const alpha = startServer("server-alpha-2", now);
    const beta = startServer("server-beta-2", now);

    const acme = alpha.admission.admit("acme-2");
    const initech = beta.admission.admit("initech-2");

    acme.write({ server: "alpha", step: 1 });
    initech.write({ server: "beta", step: 1 });
    acme.write({ server: "alpha", step: 2 });

    // Each server's DURABLE STATE ROOT is its own; only ownership is shared.
    expect(alpha.stateRoot).not.toBe(beta.stateRoot);

    // Both journals are readable from either handle: the control plane is genuinely shared.
    expect(beta.store.readFenced("acme-2")).toHaveLength(2);
    expect(alpha.store.readFenced("initech-2")).toHaveLength(1);

    // And neither can write to the other's tenant.
    expect(() => beta.admission.admit("acme-2")).toThrowError(TenantLeaseError);
  });

  it("failover: a server that stops renewing loses its tenants, and its late writes are refused", () => {
    const now = 1_900_200_000_000;
    const alpha = startServer("server-alpha-3", now);
    const beta = startServer("server-beta-3", now);

    const acme = alpha.admission.admit("acme-3");
    acme.write({ phase: "before-the-crash" });

    // Alpha dies: it stops renewing and its clock stops advancing. It announces nothing.
    alpha.stopHeartbeat();

    // Beta's clock passes the TTL and it takes over.
    beta.clock = now + TTL_MS + 1;
    const takenOver = beta.admission.admit("acme-3");
    expect(takenOver.token).toBeGreaterThan(acme.token);
    expect(beta.admission.serving()).toContain("acme-3");

    // Alpha comes back believing nothing changed - and is refused BY THE STORE.
    let refusal: TenantLeaseError | undefined;
    try {
      acme.write({ phase: "must-never-land" });
    } catch (error) {
      refusal = error as TenantLeaseError;
    }
    expect(refusal?.code).toBe("fenced_out");
    expect(refusal?.currentOwnerId).toBe("server-beta-3");

    // Beta continues the tenant's history; alpha's late write is absent from it.
    takenOver.write({ phase: "after-failover" });
    const journal = beta.store.readFenced("acme-3");
    expect(journal.map((entry) => (entry.payload as { phase: string }).phase)).toEqual([
      "before-the-crash",
      "after-failover"
    ]);
  });

  it("a graceful handover needs no TTL wait at all", () => {
    const now = 1_900_300_000_000;
    const alpha = startServer("server-alpha-4", now);
    const beta = startServer("server-beta-4", now);

    alpha.admission.admit("acme-4");
    // A rolling deploy: the outgoing server surrenders, and the incoming one starts serving at once.
    alpha.admission.surrender("acme-4");
    beta.clock = now + 1;
    const taken = beta.admission.admit("acme-4");

    expect(taken.tenantId).toBe("acme-4");
    expect(alpha.admission.serving()).not.toContain("acme-4");
  });

  it("a placement-assigned server refuses even a FREE tenant it was not given", () => {
    const now = 1_900_400_000_000;
    const store = openStore();
    const manager = createTenantLeaseManager({
      store,
      ownerId: "server-strict",
      ttlMs: TTL_MS,
      renewIntervalMs: 5_000,
      clock: () => now
    });
    // Once a placement service assigns tenants, self-assignment is a bug, not a convenience.
    const strict = createTenantAdmission({ manager, acquireOnDemand: false });
    try {
      expect(strict.tryAdmit("unassigned-tenant")).toBeUndefined();
      expect(() => strict.admit("unassigned-tenant")).toThrowError(/not assigned/i);

      manager.acquire("assigned-tenant");
      expect(strict.admit("assigned-tenant").tenantId).toBe("assigned-tenant");
    } finally {
      manager.close();
      store.close();
    }
  });
});
