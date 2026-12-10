import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { studioAuditLocation } from "./interrupts/controls.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { openPostgresPool, transaction } from "./runs/postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./runs/postgres-run-store.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { DeploymentControl } from "./store/revision-control.js";
import { openPostgresRevisionLedger, type RevisionLedger } from "./store/revision-ledger.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";
import { sqliteTransaction } from "./store/sqlite.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const deploymentId = "stop-restore";
const operator = "operator";
const one: RuntimeIdentity = { deploymentId, runtimeId: "one", incarnation: "boot-one", revision: 1 };
const two: RuntimeIdentity = { deploymentId, runtimeId: "two", incarnation: "boot-two", revision: 2 };
const refused = { status: 503, code: "deployment_stopped" };
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface RestorableControl {
  readonly ledger: RevisionLedger;
  restore(row: DeploymentControl): Promise<void>;
}

// Simulate the control tables from an earlier consistent backup on the real backend. Keep the local files on the newer timeline.
async function restorable(location: string, backend: "SQLite" | "Postgres"): Promise<RestorableControl> {
  if (backend === "SQLite") {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
    cleanups.push(() => store.close());
    return { ledger: store.revisionLedger, async restore(row) {
      const db = store.sqlite;
      sqliteTransaction(db, () => {
        db.prepare("DELETE FROM studio_deployment_control_writes WHERE deployment_id = ? AND version > ?").run(deploymentId, row.version);
        db.prepare("UPDATE studio_deployment_control SET version = ?, mode = ?, actor = ?, reason = ?, changed_at = ? WHERE deployment_id = ?")
          .run(row.version, row.mode, row.actor, row.reason, row.changedAt, deploymentId);
      });
    } };
  }
  const schema = `omega_stop_restore_${process.pid}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const ledger = await openPostgresRevisionLedger(url!, { schema });
  cleanups.push(() => ledger.close());
  const sql = await openPostgresPool(url!, schema, 1);
  cleanups.push(() => sql.end());
  return { ledger, async restore(row) {
    await transaction(sql, "restore test control snapshot", async (query) => {
      await query("DELETE FROM studio_deployment_control_writes WHERE deployment_id = $1 AND version > $2", [deploymentId, row.version]);
      await query("UPDATE studio_deployment_control SET version = $1, mode = $2, actor = $3, reason = $4, changed_at = $5 WHERE deployment_id = $6",
        [row.version, row.mode, row.actor, row.reason, row.changedAt, deploymentId]);
    });
  } };
}

describe.each(["SQLite", "Postgres"] as const)("deployment control restore (%s)", (backend) => {
  it.skipIf(backend === "Postgres" && !url)("recovers offline from a lower stopped row without resuming it or losing receipts", async () => {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "stop-restore-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const location = path.join(dir, "studio.sqlite");
    const { ledger, restore } = await restorable(location, backend);
    const receipts = await StudioReceiptLog.open(studioAuditLocation(location), () => new Date(), path.extname(location));
    cleanups.push(() => receipts.close());
    await ledger.ownership.register(one, 300_000);
    expect(await ledger.ownership.activate(one, 0, 1)).toBe(1);
    await ledger.ownership.register(two, 300_000);
    expect(await ledger.ownership.activate(two, 1, 1)).toBe(2);
    const open = async (identity: RuntimeIdentity) => {
      const stop = StudioDeploymentStop.open(location, receipts);
      cleanups.push(() => stop.close());
      await stop.bindShared(ledger, identity);
      return stop;
    };
    const owner = await open(one), peer = await open(two);
    await owner.stop({ by: operator, reason: "restored stop", cancelInFlight: true });
    const backup = (await ledger.readDeploymentControl(deploymentId))!;
    expect(backup).toMatchObject({ version: 1, mode: "emergency" });
    await owner.resume({ by: operator, version: 1 });
    await owner.stop({ by: operator, reason: "later stop" });
    await owner.resume({ by: operator, version: 3 });
    expect(await peer.readState()).toEqual({ version: 4, stopped: null });
    const original = await receipts.list();
    expect(original.total).toBe(4);
    await owner.close();
    await peer.close();
    await restore(backup);

    const regressed = await open(two);
    expect(regressed.controlRegression()).toEqual({ version: 1, highWater: 4 });
    await expect(regressed.readState()).rejects.toMatchObject(refused);
    await expect(regressed.stop({ by: operator })).rejects.toMatchObject(refused);
    await expect(regressed.resume({ by: operator, current: true })).rejects.toMatchObject(refused);
    await regressed.close();

    // Perform the documented edit with all controllers offline. The shared file (no high-water) is left in place.
    const stopFile = `${location}.deployment-stop.json`;
    const shared = await readFile(stopFile, "utf8");
    expect(JSON.parse(shared)).toMatchObject({ stopped: null });
    const names = (await readdir(dir)).filter(name => /^studio\.sqlite\.deployment-stop\.runtime-[0-9a-f]{32}\.json$/.test(name));
    expect(names).toHaveLength(2);
    for (const name of names) {
      const file = path.join(dir, name), saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      expect(saved).toMatchObject({ deploymentId, stopped: null, controlHighWater: { version: 4 } });
      expect(saved).not.toHaveProperty("resumeReceipt");
      expect(saved).not.toHaveProperty("adoptedResumes");
      expect(saved).not.toHaveProperty("ownVersion");
      delete saved.controlHighWater;
      await writeFile(`${file}.tmp`, JSON.stringify(saved), { flag: "wx", mode: 0o600 });
      await rename(`${file}.tmp`, file);
    }

    const recovered = await open(two);
    expect(recovered.controlRegression()).toBeUndefined();
    expect(await recovered.readState()).toEqual({ version: 1, stopped: { at: new Date(backup.changedAt).toISOString(),
      by: operator, reason: "restored stop", cancelInFlight: true } });
    expect(await readFile(stopFile, "utf8")).toBe(shared);
    const work = vi.fn(() => "admitted");
    await expect(recovered.withAdmission(work)).rejects.toMatchObject(refused);
    expect(work).not.toHaveBeenCalled();
    await expect(recovered.resume({ by: operator, version: 4 })).rejects.toMatchObject({ status: 409 });
    expect(await receipts.list()).toEqual(original);
    expect(await ledger.readDeploymentControl(deploymentId)).toEqual(backup);

    const { version } = await recovered.readState();
    await recovered.resume({ by: operator, version });
    expect(await recovered.readState()).toEqual({ version: 2, stopped: null });
    await expect(recovered.withAdmission(work)).resolves.toBe("admitted");
    const after = await receipts.list();
    expect(after.total).toBe(original.total + 1);
    const oldIds = new Set(original.receipts.map(({ id }) => id));
    expect(after.receipts.filter(({ id }) => oldIds.has(id))).toEqual(original.receipts);
    expect(after.receipts.filter(({ id }) => !oldIds.has(id))).toMatchObject([
      { action: "deployment.resume", actor: operator, detail: { reason: "restored stop", cancelInFlight: true } }
    ]);
  });
});
