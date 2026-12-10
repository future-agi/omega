import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const clock = () => new Date("2025-06-01T00:00:00Z");
const cleanups: Array<() => unknown> = [];
const recordKey = ({ deploymentId, runtimeId }: RuntimeIdentity) => createHash("sha256").update(JSON.stringify([deploymentId, runtimeId])).digest("hex").slice(0, 32);
const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
async function fixture() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-stop-r3-review-a-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  const ledger = store.revisionLedger;
  const runtime: RuntimeIdentity = { deploymentId: "stop-r3-review-a", runtimeId: "uuid-boot-one", incarnation: "inc-one", revision: 1 };
  const activate = async (identity: RuntimeIdentity, expected: number) => {
    await ledger.ownership.register(identity, 300_000);
    expect(await ledger.ownership.activate(identity, expected, 1)).toBe(expected + 1);
  };
  await activate(runtime, 0);
  const open = async (identity = runtime) => {
    const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
    const ctl = StudioDeploymentStop.open(location, log, clock);
    cleanups.push(() => log.close(), () => ctl.close());
    await ctl.bindShared(ledger, identity);
    return { ctl, log, ids: async (action: string) => (await log.list()).receipts.filter(receipt => receipt.action === action).map(receipt => receipt.id) };
  };
  const row = () => ledger.readDeploymentControl(runtime.deploymentId);
  const shared = `${location}.deployment-stop.json`;
  const legacy = (context: object) => writeFile(shared, JSON.stringify(context));
  const record = (identity = runtime) => `${location}.deployment-stop.runtime-${recordKey(identity)}.json`;
  return { shared, ledger, runtime, activate, open, row, legacy, record };
}
const localStop = { at: clock().toISOString(), by: "operator", reason: "maintenance", cancelInFlight: false };

it("(A1) recovers the committed resume audit after a production-style restart that rotates runtimeId", async () => {
  const d = await fixture(), a = await d.open();
  await a.ctl.stop({ by: "operator" });
  const failed = vi.spyOn(a.log, "append").mockRejectedValueOnce(new Error("audit offline"));
  await a.ctl.resume({ by: "operator" });
  const draft = failed.mock.calls.at(-1)![0];
  expect(draft).toMatchObject({ action: "deployment.resume", id: expect.any(String) });
  expect(await d.row()).toMatchObject({ version: 2, mode: "running" });
  expect(await a.ids("deployment.resume")).toEqual([]);
  await a.ctl.close();
  // The managed runtime factory creates a new runtimeId as well as incarnation on every boot.
  const next = { ...d.runtime, runtimeId: "uuid-boot-two", incarnation: "inc-two" };
  await d.activate(next, 1);
  const b = await d.open(next);
  await b.ctl.stop({ by: "operator", reason: "forces all owed receipts to settle" });
  expect(await b.ids("deployment.resume")).toEqual([draft.id]);
  // The draining source still holds a live lease, so the adopter leaves its record on disk.
  expect(await readJson(d.record())).toMatchObject({ ...d.runtime, owedReceipts: [{ id: draft.id }] });
});

it("(A1) refuses admission for an adopted unpublished stop and reclaims only retired records", async () => {
  const d = await fixture(), a = await d.open();
  const writes = vi.spyOn(d.ledger, "writeDeploymentControl").mockResolvedValue({ written: false, reason: "version", version: 0 });
  await expect(a.ctl.stop({ by: "operator", reason: "local stop" })).rejects.toMatchObject({ status: 409 });
  writes.mockRestore();
  const source = await readJson(d.record()), pending = source.stopReceipt;
  expect(source).not.toHaveProperty("version");
  await a.ctl.close();
  await d.ledger.ownership.revoke(d.runtime, 1);
  const foreign = { ...d.runtime, deploymentId: "other-deployment" };
  await writeFile(d.record(foreign), JSON.stringify({ ...foreign, stopped: localStop, owedReceipts: [
    { id: "foreign-receipt", action: "deployment.stop", by: "operator", detail: {} }
  ] }));

  const next = { ...d.runtime, runtimeId: "uuid-boot-two", incarnation: "inc-two" };
  await d.activate(next, 1);
  const b = await d.open(next);
  await expect(readFile(d.record())).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readJson(d.record(foreign))).toMatchObject({ ...foreign });
  expect(() => b.ctl.admit()).toThrow(/stopped/);
  expect(await d.row()).toBeUndefined();
  await expect(b.ctl.stop({ by: "operator" })).resolves.toMatchObject({ stopped: { reason: "local stop" } });
  expect(await d.row()).toMatchObject({ mode: "stopped", version: 1, reason: "local stop" });
  expect(await b.ids("deployment.stop")).toEqual([(pending as { id: string }).id]);
});

it("(A1) copies multiple unresolved resumes and settles them from exact CAS evidence on a later read", async () => {
  const d = await fixture(), a = await d.open();
  await a.ctl.stop({ by: "operator" });
  const writes = vi.spyOn(d.ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("lost first write"));
  await expect(a.ctl.resume({ by: "operator", version: 1 })).rejects.toThrow("lost first write");
  const first = writes.mock.calls[0]![0];
  await a.ctl.close();

  const next = { ...d.runtime, runtimeId: "uuid-boot-two", incarnation: "inc-two" };
  await d.activate(next, 1);
  const b = await d.open(next);
  writes.mockRejectedValueOnce(new Error("lost second write"));
  await expect(b.ctl.resume({ by: "operator", version: 1 })).rejects.toThrow("lost second write");
  const second = writes.mock.calls[1]![0];
  expect(first.operationId).not.toEqual(second.operationId);
  await b.ctl.close();

  const last = { ...d.runtime, runtimeId: "uuid-boot-three", incarnation: "inc-three" };
  await d.activate(last, 2);
  const c = await d.open(last);
  const saved = await readJson(d.record(last));
  expect(saved.adoptedResumes).toHaveLength(2);
  expect(saved.adoptedResumes).toEqual(expect.arrayContaining([{ id: first.operationId }, { id: second.operationId }].map(item => expect.objectContaining(item))));
  expect(await c.ids("deployment.resume")).toEqual([]);
  expect(await d.ledger.writeDeploymentControl(first)).toMatchObject({ written: true, version: 2 });
  expect(await c.ctl.readState()).toMatchObject({ stopped: null, version: 2 });
  await c.ctl.stop({ by: "operator", reason: "flush audit obligations" });
  expect(await c.ids("deployment.resume")).toEqual([first.operationId]);
  expect(await readJson(d.record(last))).not.toHaveProperty("adoptedResumes");
});

it("(A1) keeps one receipt when a live peer adopts a stop before the source finishes enriching it", async () => {
  const d = await fixture(), a = await d.open();
  const entered = gate(), finish = gate(), write = d.ledger.writeDeploymentControl.bind(d.ledger);
  vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async input => {
    const result = await write(input);
    entered.release();
    await finish.wait;
    return result;
  });
  const inProgress = a.ctl.stop({ by: "operator" });
  try {
    await Promise.race([entered.wait, inProgress.then(() => { throw new Error("publication did not pause"); })]);
    const next = { ...d.runtime, runtimeId: "uuid-boot-two", incarnation: "inc-two" };
    await d.activate(next, 1);
    const b = await d.open(next);
    await b.ctl.stop({ by: "operator" });
    const ids = await b.ids("deployment.stop");
    expect(ids).toHaveLength(1);
    finish.release();
    await expect(inProgress).resolves.toMatchObject({ stopped: { by: "operator" } });
    expect(await b.ids("deployment.stop")).toEqual(ids);
    await expect(b.log.append({ id: ids[0]!, action: "deployment.stop", actor: "other", operationId: "stopDeployment",
      summary: "Stopped deployment", detail: {} }, "id")).rejects.toThrow(/conflicts/);
  } finally { finish.release(); await inProgress.catch(() => undefined); }
});

it("(A2) does not grant the first migrating peer versionless authority over a legacy stop", async () => {
  const d = await fixture();
  expect(await d.ledger.writeDeploymentControl({ runtime: d.runtime, deploymentId: d.runtime.deploymentId,
    expectedVersion: 0, mode: "stopped", actor: "operator", reason: "maintenance" })).toMatchObject({ written: true, version: 1 });
  await d.legacy({ stopped: localStop, version: 1, ownVersion: 1 });
  const peer = { ...d.runtime, runtimeId: "different-peer", incarnation: "other-boot" };
  await d.activate(peer, 1);
  const b = await d.open(peer);
  await expect(b.ctl.resume({ by: "operator" })).rejects.toMatchObject({ status: 409 });
  expect(await readJson(d.record(peer))).not.toHaveProperty("ownVersion");
  await expect(b.ctl.resume({ by: "operator", version: 1 })).resolves.toMatchObject({ stopped: null });
});

it.each([
  { mode: "running", actor: "operator", credited: true },
  { mode: "running", actor: "peer", credited: false },
  { mode: "stopped", actor: "operator", credited: false }
] as const)("(A3) resolves old reservations without CAS evidence: $mode by $actor", async ({ mode, actor, credited }) => {
  const d = await fixture();
  const write = (expectedVersion: number, nextMode: typeof mode, by: string) => d.ledger.writeDeploymentControl({ runtime: d.runtime,
    deploymentId: d.runtime.deploymentId, expectedVersion, mode: nextMode, actor: by });
  expect(await write(0, "stopped", "operator")).toMatchObject({ written: true, version: 1 });
  // Seed the snapshot format from before writers attached an operation id to the CAS.
  await d.legacy({ stopped: localStop, version: 1, ownVersion: 1, resumeReceipt: {
    id: "legacy-reserved-id", seen: 1, action: "deployment.resume", by: "operator", detail: { reason: "maintenance", cancelInFlight: false }
  } });
  expect(await d.ledger.readDeploymentControlWrite!(d.runtime.deploymentId, "legacy-reserved-id")).toBeUndefined();
  const a = await d.open();
  expect((await readJson(d.record())).adoptedResumes).toEqual([expect.objectContaining({ id: "legacy-reserved-id", legacy: true })]);
  await a.ctl.close();
  expect(await write(1, mode, actor)).toMatchObject({ written: true, version: 2 });
  const next = { ...d.runtime, runtimeId: "uuid-boot-two", incarnation: "inc-two" };
  await d.activate(next, 1);
  const b = await d.open(next);
  await b.ctl.stop({ by: "operator", reason: "flush audit obligations" });
  expect(await b.ids("deployment.resume")).toEqual(credited ? ["legacy-reserved-id"] : []);
});

it("(A4) does not let a late first incarnation discard a committed resume obligation of its replacement", async () => {
  const d = await fixture(), a = await d.open();
  const call = gate(), finish = gate();
  const append = a.log.append.bind(a.log);
  vi.spyOn(a.log, "append").mockImplementationOnce(async (draft, once) => {
    const receipt = await append(draft, once);
    call.release(); await finish.wait; return receipt;
  });
  const originalStop = a.ctl.stop({ by: "operator" });
  try {
    await Promise.race([call.wait, originalStop.then(() => { throw new Error("stop did not pause"); })]);
    const next = { ...d.runtime, incarnation: "inc-two" };
    await d.activate(next, 1);
    const b = await d.open(next);
    const appendB = b.log.append.bind(b.log);
    const failed = vi.spyOn(b.log, "append").mockImplementation(async (draft, once) => {
      if (draft.action === "deployment.resume") throw new Error("audit offline for resume");
      return appendB(draft, once);
    });
    await b.ctl.resume({ by: "operator", version: 1 });
    const resume = failed.mock.calls.find(([draft]) => draft.action === "deployment.resume")![0];
    expect(await d.row()).toMatchObject({ mode: "running", version: 2 });
    await b.ctl.close();
    finish.release(); await originalStop;
    expect(await readJson(d.record(next))).toMatchObject({ incarnation: next.incarnation, owedReceipts: [{ id: resume.id }] });
    await a.ctl.close();
    const last = { ...d.runtime, incarnation: "inc-three" };
    await d.activate(last, 2);
    const c = await d.open(last);
    await c.ctl.stop({ by: "operator", reason: "forces all owed receipts to settle" });
    expect(await c.ids("deployment.resume")).toEqual([resume.id]);
  } finally { finish.release(); await originalStop; }
});

it.each([false, true])("(A5) finishes an interrupted legacy migration with a saved sidecar: %s", async sidecarWritten => {
  const d = await fixture();
  const receipt = { id: "legacy-owed-id", action: "deployment.stop", by: "operator", detail: {} };
  const shared = { stopped: localStop, version: 1, ownVersion: 1, owedReceipts: [receipt] };
  // Cover both a prior claim-only migration and a crash between the record rename and the marker rename.
  await d.legacy(sidecarWritten ? shared : { ...shared, receiptRuntime: recordKey(d.runtime) });
  const next = { ...d.runtime, runtimeId: "uuid-boot-two", incarnation: "inc-two" };
  if (sidecarWritten) await writeFile(d.record(next), JSON.stringify({ ...next, stopped: null, owedReceipts: [receipt] }));
  await d.activate(next, 1);
  const b = await d.open(next);
  expect(await readJson(d.shared)).toEqual({ stopped: localStop, version: 1, runtimeReceipts: true });
  await b.ctl.stop({ by: "operator", reason: "flush audit obligations" });
  expect((await b.ids("deployment.stop")).filter(id => id === receipt.id)).toEqual([receipt.id]);
});
