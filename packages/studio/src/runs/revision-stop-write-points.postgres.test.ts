import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { openPostgresRevisionLedger, PostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const clock = () => new Date("2025-06-01T00:00:00Z");
const cleanups: Array<() => void | Promise<unknown>> = [];
let serial = 0;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runRevisionStopPostgresCleanups(cleanups);
});

async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-stop-write-pg-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const schema = `omega_stop_write_points_${process.pid}_${++serial}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const init = await openPostgresRevisionLedger(url!, { schema });
  await init.close();
  const admin = await openPostgresPool(url!, schema, 1);
  cleanups.push(() => admin.end());
  const location = path.join(dir, "studio.sqlite");
  const deploymentId = "stop-write-points";
  let generation = 0;
  const boot = async (runtimeId = "owner") => {
    const runtime: RuntimeIdentity = { deploymentId, runtimeId, incarnation: `boot-${generation + 1}`, revision: 1 };
    const pool = await openPostgresPool(url!, schema, 1);
    let ended = false;
    const endPool = async () => { if (!ended) { ended = true; await pool.end(); } };
    cleanups.push(endPool);
    const ledger = new PostgresRevisionLedger(pool, { host: "local", port: 5432, database: "test" }, schema);
    const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
    cleanups.push(() => log.close());
    const stop = StudioDeploymentStop.open(location, log, clock);
    await ledger.ownership.register(runtime, 60_000);
    expect(await ledger.ownership.activate(runtime, generation, 1)).toBe(++generation);
    await stop.bindShared(ledger, runtime);
    const hash = createHash("sha256").update(JSON.stringify([deploymentId, runtime.runtimeId])).digest("hex").slice(0, 32);
    const record = `${location}.deployment-stop.runtime-${hash}.json`;
    return {
      pool, ledger, log, stop, runtime,
      snapshot: async () => JSON.parse(await readFile(record, "utf8")) as { stopReceipt?: { id: string }; stopIdentity?: { writeId: string }; resumeReceipt?: { id: string } },
      row: () => ledger.readDeploymentControl(deploymentId),
      evidence: (id: string) => ledger.readDeploymentControlWrite(deploymentId, id),
      ids: async (action: string) => (await log.list()).receipts.filter(receipt => receipt.action === action).map(({ id }) => id),
      discard: async () => { log.close(); await endPool(); }
    };
  };
  return { boot, admin };
}

const sides = ["before", "after"] as const;
const points = ["control write", "operation ledger insert", "commit"] as const;
const cases = (["stop", "resume"] as const).flatMap(operation => points.flatMap(point => sides.map(side => ({ operation, point, side }))));

type Boot = Awaited<ReturnType<Awaited<ReturnType<typeof deployment>>["boot"]>>;

async function expectRepublished(a: Boot, priorWrite: string, version: number) {
  const writeId = (await a.snapshot()).stopIdentity!.writeId;
  expect(writeId).not.toBe(priorWrite);
  expect(await a.evidence(priorWrite)).toBeUndefined();
  expect(await a.evidence(writeId)).toBe(version);
}
function disconnectAt(a: Boot, admin: Awaited<ReturnType<typeof openPostgresPool>>, side: typeof sides[number], cut: {
  statement: string;
  match?: string;
  atCommit?: boolean;
  afterDisconnect?: () => void;
}) {
  const connect = a.pool.connect.bind(a.pool);
  let disconnected = false;
  vi.spyOn(a.pool, "connect").mockImplementation(async () => {
    const client = await connect(), query = client.query.bind(client);
    let sawWrite = false;
    return {
      on: client.on.bind(client), off: client.off.bind(client), release: client.release.bind(client),
      query: async (text, values) => {
        sawWrite ||= text.startsWith(cut.statement);
        const match = cut.atCommit ? sawWrite && text === "COMMIT" : text.startsWith(cut.match ?? cut.statement);
        if (disconnected || !match) return query(text, values);
        const ownPid = Number((await query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
        if (side === "after") await query(text, values);
        const terminated = await admin.query("SELECT pg_terminate_backend($1, 5000) AS terminated", [ownPid]);
        expect(terminated.rows[0]?.terminated).toBe(true);
        disconnected = true;
        cut.afterDisconnect?.();
        return query("SELECT 1");
      }
    };
  });
  return () => disconnected;
}

describe.skipIf(!url)("deployment stop write points (Postgres)", { timeout: 30_000 }, () => {
  it.each(cases)("restarts a $operation interrupted $side the $point", async ({ operation, point, side }) => {
    const d = await deployment(), a = await d.boot();
    const resume = operation === "resume", expectedVersion = resume ? 1 : 0;
    const action = resume ? "deployment.resume" : "deployment.stop";
    const actor = "operator";
    const perform = (b: typeof a) => resume ? b.stop.resume({ by: actor, version: expectedVersion }) : b.stop.stop({ by: actor });
    if (resume) await a.stop.stop({ by: actor });
    const committed = point === "commit" && side === "after";
    const interrupted = disconnectAt(a, d.admin, side, {
      statement: "INSERT INTO studio_deployment_control (",
      ...(point === "operation ledger insert" ? { match: "INSERT INTO studio_deployment_control_writes (" } : {}),
      atCommit: point === "commit",
      ...(committed && resume ? { afterDisconnect: () => {
        // The failed process cannot resolve an ambiguous commit using a new connection.
        vi.spyOn(a.ledger, "readDeploymentControl").mockRejectedValueOnce(new Error("connection ended"));
      } } : {})
    });
    await expect(perform(a)).rejects.toThrow();
    expect(interrupted()).toBe(true);
    const snapshot = await a.snapshot(), id = (resume ? snapshot.resumeReceipt : snapshot.stopReceipt)!.id;
    expect(await a.ids(action)).toEqual([]);
    // End the old pool without calling the deployment stop controller's close method.
    await a.discard();
    const b = await d.boot();
    const version = expectedVersion + 1;
    if (!committed) {
      if (resume) expect(await b.row()).toMatchObject({ version: expectedVersion, mode: "stopped" });
      else expect(await b.row()).toBeUndefined();
      expect(() => b.stop.assertRunning()).toThrow(/stopped/);
      expect(await b.evidence(id)).toBeUndefined();
      expect(await b.ids(action)).toEqual([]);
      await perform(b);
    }
    const mode = resume ? "running" : "stopped";
    expect(await b.row()).toMatchObject({ version, mode });
    if (!resume && !committed) await expectRepublished(b, id, version);
    else expect(await b.evidence(id)).toBe(version);
    await vi.waitFor(async () => expect(await b.ids(action)).toEqual([id]));
    expect(await b.ledger.writeDeploymentControl({ deploymentId: b.runtime.deploymentId, runtime: b.runtime, actor,
      expectedVersion, mode, operationId: "stale-verification" })).toEqual({ written: false, reason: "version", version });
    expect(await b.evidence("stale-verification")).toBeUndefined();
    expect(await b.row()).toMatchObject({ version, mode });
    expect(await b.ids(action)).toEqual([id]);
  });

  it.each([false, true].flatMap(cancelInFlight => sides.map(side => ({ cancelInFlight, side }))))(
    "recovers a stop with cancelInFlight=$cancelInFlight interrupted $side commit on a rotated boot", async ({ cancelInFlight, side }) => {
      const d = await deployment(), a = await d.boot();
      const by = "operator";
      if (cancelInFlight) await a.stop.stop({ by });
      const priorIds = await a.ids("deployment.stop");
      const interrupted = disconnectAt(a, d.admin, side, { statement: "INSERT INTO studio_deployment_control (", atCommit: true });
      await expect(a.stop.stop({ by, cancelInFlight })).rejects.toThrow();
      expect(interrupted()).toBe(true);
      const id = (await a.snapshot()).stopReceipt!.id;
      expect(await a.ids("deployment.stop")).toEqual(priorIds);
      await a.discard();

      const b = await d.boot("replacement");
      const version = cancelInFlight ? 2 : 1, mode = cancelInFlight ? "emergency" : "stopped";
      if (side === "before") {
        await b.stop.readState();
        await new Promise<void>(resolve => setImmediate(resolve));
        if (cancelInFlight) expect(await b.row()).toMatchObject({ version: 1, mode: "stopped" });
        else expect(await b.row()).toBeUndefined();
        expect(await b.evidence(id)).toBeUndefined();
        expect(() => b.stop.assertRunning()).toThrow(/stopped/);
        expect(await b.ids("deployment.stop")).toEqual(priorIds);
        await b.stop.stop({ by, cancelInFlight });
      }
      expect(await b.row()).toMatchObject({ version, mode });
      if (side === "before") await expectRepublished(b, id, version);
      else expect(await b.evidence(id)).toBe(version);
      await vi.waitFor(async () => expect(await b.ids("deployment.stop")).toEqual([id, ...priorIds]));
      expect(await b.log.verify()).toMatchObject({ ok: true });
    });

  it.each((["enroll", "settle"] as const).flatMap(operation => (["before statement", "after statement", "after commit"] as const)
    .map(point => ({ operation, point }))))("restarts a shared cancellation $operation interrupted $point", async ({ operation, point }) => {
    const d = await deployment(), a = await d.boot();
    await a.stop.stop({ by: "operator", cancelInFlight: true });
    const key = { deploymentId: a.runtime.deploymentId, runId: "running-at-stop", attemptId: "first-attempt", receiptId: "reserved-cancel" };
    const enroll = (b: Boot, receiptId = key.receiptId) => b.ledger.enrollStopCancellation({ ...key, receiptId, runtime: b.runtime });
    const settle = (b: Boot) => b.ledger.settleStopCancellation({ ...key, runtime: b.runtime });
    if (operation === "settle") await enroll(a);
    const committed = point === "after commit";
    const interrupted = disconnectAt(a, d.admin, point === "before statement" ? "before" : "after", {
      statement: operation === "enroll" ? "INSERT INTO studio_stop_cancellations " : "UPDATE studio_stop_cancellations SET state",
      atCommit: committed
    });
    await expect((operation === "enroll" ? enroll : settle)(a)).rejects.toThrow();
    expect(interrupted()).toBe(true);
    await a.discard();
    const b = await d.boot();
    const pending = (operation === "enroll") === committed;
    expect(await b.row()).toMatchObject({ version: 1, mode: "emergency" });
    const { deploymentId, runId, attemptId, receiptId } = key;
    expect(await b.ledger.pendingStopCancellations(deploymentId)).toEqual(pending ? [{ deploymentId, runId, attemptId, receiptId }] : []);
    if (operation === "enroll") expect(await enroll(b)).toMatchObject({ enrolled: !committed, receiptId, state: "pending" });
    expect(await settle(b)).toBe(operation === "enroll" || !committed);
    expect(await enroll(b, "replacement-cancel")).toEqual({ enrolled: false, receiptId, state: "settled" });
  });
});
