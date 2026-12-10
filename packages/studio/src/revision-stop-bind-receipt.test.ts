// A published local stop lifted by a peer must still be audited, whether the lift is observed live or at bind.
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import type { DeploymentControl, DeploymentControlWrite } from "./store/revision-control.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const runtime = { deploymentId: "d", revision: 1, runtimeId: "one", incarnation: "boot-1" };

function joinRuntimeRecord(dir: string, runtimeId = runtime.runtimeId): string {
  const files = readdirSync(dir).filter(file => /^studio\.sqlite\.deployment-stop\.runtime-[0-9a-f]{32}\.json$/.test(file) &&
    JSON.parse(readFileSync(path.join(dir, file), "utf8")).runtimeId === runtimeId);
  expect(files).toHaveLength(1);
  return path.join(dir, files[0]!);
}

function fakes() {
  let row: DeploymentControl | undefined;
  const ledger = {
    sync: undefined,
    async readDeploymentControl() { return row; },
    async writeDeploymentControl(given: DeploymentControlWrite) {
      const version = row?.version ?? 0;
      if (given.expectedVersion !== version) return { written: false as const, reason: "version" as const, version };
      row = { version: version + 1, mode: given.mode, actor: given.actor, reason: given.reason ?? null, changedAt: Date.now() };
      return { written: true as const, version: row.version };
    }
  };
  const written = new Map<string, { action: string }>();
  const receipts = {
    failing: true,
    async get(id: string) { return written.get(id); },
    async append(entry: { id?: string; action: string }) {
      if (receipts.failing) throw new Error("audit outage");
      written.set(entry.id ?? String(written.size), entry);
      return entry;
    }
  };
  const peerResume = (actor: string) => {
    row = { version: row!.version + 1, mode: "running", actor, reason: null, changedAt: Date.now() };
    written.set(`peer-resume-${row.version}`, { action: "deployment.resume" });
  };
  return { ledger, receipts, written, peerResume };
}

describe("lens: stop lifted at bind", () => {
  async function stoppedWithOwedReceipt() {
    const dir = await mkdtemp(path.join(tmpdir(), "lens-bind-")); dirs.push(dir);
    const location = path.join(dir, "studio.sqlite");
    const f = fakes();
    const a = StudioDeploymentStop.open(location, f.receipts as never);
    await a.bindShared(f.ledger as never, runtime);
    await expect(a.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("audit outage");
    expect(JSON.parse(readFileSync(`${location}.deployment-stop.json`, "utf8"))).toMatchObject({ version: 1 });
    const record = joinRuntimeRecord(dir);
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ version: 1, stopReceipt: { by: "operator" } });
    return { location, f, a };
  }

  it("migrates legacy receipt fields once while preserving the shared snapshot", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lens-bind-migration-")); dirs.push(dir);
    const location = path.join(dir, "studio.sqlite"), shared = `${location}.deployment-stop.json`;
    const f = fakes();
    const stopped = { at: "2026-11-23T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: false };
    const stopReceipt = { id: "legacy-stop", by: "operator", detail: { reason: "maintenance" } };
    const cancellations = [{ runId: "test-run", receiptId: "test-cancel", by: "operator", settled: true }];
    writeFileSync(shared, JSON.stringify({ stopped, version: 1, cancellations, ownVersion: 1, stopReceipt }));
    await f.ledger.writeDeploymentControl({ deploymentId: runtime.deploymentId, runtime, expectedVersion: 0,
      mode: "stopped", actor: "operator", reason: "maintenance" });

    const owner = StudioDeploymentStop.open(location, f.receipts as never);
    const peer = StudioDeploymentStop.open(location, f.receipts as never); // Both processes may open the legacy snapshot.
    await owner.bindShared(f.ledger as never, runtime);
    await peer.bindShared(f.ledger as never, { ...runtime, runtimeId: "peer" });
    expect(peer.state().stopped).toBeNull();
    await expect(peer.resume({ by: "operator" })).rejects.toMatchObject({ status: 409 });
    expect(JSON.parse(readFileSync(shared, "utf8"))).toEqual({ stopped, version: 1, cancellations, runtimeReceipts: true });
    const record = joinRuntimeRecord(dir);
    expect(statSync(record).mode & 0o777).toBe(0o600);
    const migrated = JSON.parse(readFileSync(record, "utf8"));
    expect(migrated).toMatchObject({ stopped, version: 1, stopReceipt });
    expect(migrated).not.toHaveProperty("ownVersion");
    expect(JSON.parse(readFileSync(joinRuntimeRecord(dir, "peer"), "utf8"))).toMatchObject({ stopped: null, owedReceipts: [stopReceipt] });
    await owner.close();
    await peer.close();
    const restarted = StudioDeploymentStop.open(location, f.receipts as never);
    await restarted.bindShared(f.ledger as never, { ...runtime, incarnation: "boot-2" });
    f.receipts.failing = false;
    await expect(restarted.resume({ by: "operator", version: 1 })).resolves.toMatchObject({ stopped: null });
    expect([...f.written.values()].map(({ action }) => action)).toEqual(["deployment.stop", "deployment.resume"]);
    await restarted.close();
  });

  it("while up: observing the peer's resume writes the owed stop receipt", async () => {
    const { f, a } = await stoppedWithOwedReceipt();
    f.receipts.failing = false;
    f.peerResume("peer");
    await a.refresh();
    expect(a.state().stopped).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([...f.written.values()].map((r) => r.action)).toContain("deployment.stop");
  });

  it("across a restart: observing the lift at bind writes the owed stop receipt", async () => {
    const { location, f, a } = await stoppedWithOwedReceipt();
    await a.close(); // stands in for a crash with the receipt owed
    f.receipts.failing = false;
    f.peerResume("peer");
    const restarted = StudioDeploymentStop.open(location, f.receipts as never);
    await restarted.bindShared(f.ledger as never, runtime);
    expect(restarted.state().stopped).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([...f.written.values()].map((r) => r.action)).toContain("deployment.stop");
  });
});
