import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol";
import { StudioRunRegistry } from "./active-runs.js";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { bindStudioDeploymentStop } from "./deployment-stop-effects.js";
import { StudioAuditFile } from "./receipts/audit-file.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import type { StudioServerState } from "./routes/route.js";
import { cancelStudioRun } from "./runs/cancel.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

type Snapshot = {
  stopped?: object | null;
  version?: number;
  runtimeReceipts?: boolean;
  stopReceipt?: { id: string; detail: { cancelled?: number } };
  stopIdentity?: { writeId: string };
  resumeReceipt?: { id: string };
  owedReceipts?: { id: string }[];
  cancellations?: { runId: string; receiptId: string; settled: boolean; receipt?: object }[];
};
type FileEdge = "before temp write" | "partial temp write" | "after temp write" | "before rename" | "after rename";
const crash = new Error("injected write interruption");
const disk = vi.hoisted(() => ({ fault: undefined as {
  edge: FileEdge;
  match(file: string, value: Snapshot): boolean;
  hit?: { temp: string; value: Snapshot };
} | undefined }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync(file: Parameters<typeof fs.writeFileSync>[0], data: Parameters<typeof fs.writeFileSync>[1], opts?: Parameters<typeof fs.writeFileSync>[2]) {
      const fault = disk.fault;
      if (fault !== undefined && fault.hit === undefined && !fault.edge.endsWith("rename") && typeof file === "string" &&
          typeof data === "string" && /\.deployment-stop(?:\.runtime-[a-f0-9]+)?\.json\.[a-f0-9-]+\.tmp$/.test(file)) {
        const value = JSON.parse(data) as Snapshot;
        if (fault.match(file.replace(/\.[a-f0-9-]+\.tmp$/, ""), value)) {
          fault.hit = { temp: file, value };
          if (fault.edge === "partial temp write") fs.writeFileSync(file, data.slice(0, data.length / 2), opts);
          if (fault.edge === "after temp write") fs.writeFileSync(file, data, opts);
          throw crash;
        }
      }
      fs.writeFileSync(file, data, opts);
    },
    renameSync(from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) {
      const fault = disk.fault;
      if (fault !== undefined && fault.hit === undefined && fault.edge.endsWith("rename") && typeof from === "string" &&
          typeof to === "string" && /\.deployment-stop(?:\.runtime-[a-f0-9]+)?\.json$/.test(to)) {
        const value = JSON.parse(fs.readFileSync(from, "utf8")) as Snapshot;
        if (fault.match(to, value)) {
          fault.hit = { temp: from, value };
          if (fault.edge === "after rename") fs.renameSync(from, to);
          throw crash;
        }
      }
      fs.renameSync(from, to);
    },
    rmSync(file: Parameters<typeof fs.rmSync>[0], opts?: Parameters<typeof fs.rmSync>[1]) {
      // A process exit skips the temp file's finally block.
      if (file !== disk.fault?.hit?.temp) fs.rmSync(file, opts);
    }
  };
});

const clock = () => new Date("2025-06-01T00:00:00Z");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  disk.fault = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-stop-write-points-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const shared = `${location}.deployment-stop.json`;
  const deploymentId = "write-points";
  let generation = 0;
  const boot = async (runtimeId = "owner", bind = true) => {
    const runtime: RuntimeIdentity = { deploymentId, runtimeId, incarnation: `boot-${generation + 1}`, revision: 1 };
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
    cleanups.push(() => store.close());
    const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
    cleanups.push(() => log.close());
    const stop = StudioDeploymentStop.open(location, log, clock);
    const ledger = store.revisionLedger;
    const hash = createHash("sha256").update(JSON.stringify([deploymentId, runtimeId])).digest("hex").slice(0, 32);
    const file = `${location}.deployment-stop.runtime-${hash}.json`;
    await ledger.ownership.register(runtime, 60_000);
    expect(await ledger.ownership.activate(runtime, generation, 1)).toBe(++generation);
    const startup = () => stop.bindShared(ledger, runtime);
    if (bind) await startup();
    return {
      stop, store, log, ledger, runtime, file, startup,
      snapshot: () => JSON.parse(readFileSync(file, "utf8")) as Snapshot,
      row: () => ledger.readDeploymentControl(deploymentId),
      evidence: (id: string) => ledger.readDeploymentControlWrite!(deploymentId, id),
      ids: async (action: "deployment.stop" | "deployment.resume") => (await log.list()).receipts.filter(receipt => receipt.action === action).map(({ id }) => id),
      // Drop only database handles. Do not invoke the controller's graceful shutdown path.
      discard: () => { log.close(); store.close(); }
    };
  };
  return { boot, shared, location, audit: path.join(dir, "audit.sqlite") };
}

type Boot = Awaited<ReturnType<Awaited<ReturnType<typeof deployment>>["boot"]>>;
const edges = ["before rename", "after rename"] as const;
const fileEdges = ["before temp write", "partial temp write", "after temp write", ...edges] as const;
const sides = ["before", "after"] as const;
const operator = { by: "operator" };
const stopAt = (a: Boot) => a.stop.stop(operator);
const resumeAt = (a: Boot) => a.stop.resume({ ...operator, version: 1 });

function interruptFile(edge: FileEdge, match: NonNullable<typeof disk.fault>["match"]): NonNullable<typeof disk.fault> {
  return disk.fault = { edge, match };
}

async function expectRepublished(a: Boot, priorWrite: string, version: number) {
  const writeId = a.snapshot().stopIdentity!.writeId;
  expect(writeId).not.toBe(priorWrite);
  expect(await a.evidence(priorWrite)).toBeUndefined();
  expect(await a.evidence(writeId)).toBe(version);
}

async function expectReceipt(a: Boot, action: "deployment.stop" | "deployment.resume", id: string) {
  await vi.waitFor(async () => expect(await a.ids(action)).toEqual([id]));
  await a.stop.readState();
  expect(await a.ids(action)).toEqual([id]);
  expect(await a.log.verify()).toMatchObject({ ok: true });
}

function interruptCas(a: Boot, side: typeof sides[number]) {
  const write = a.ledger.writeDeploymentControl.bind(a.ledger);
  return vi.spyOn(a.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
    if (side === "after") {
      expect(await write(request)).toMatchObject({ written: true });
      // An exited process cannot resolve the lost acknowledgement by querying the ledger.
      vi.spyOn(a.ledger, "readDeploymentControl").mockRejectedValueOnce(crash);
    }
    throw crash;
  });
}

function interruptStatement(a: Boot, prefix: string, side: typeof sides[number]) {
  const prepare = a.store.sqlite.prepare.bind(a.store.sqlite);
  let hit = false;
  vi.spyOn(a.store.sqlite, "prepare").mockImplementation(sql => {
    const statement = prepare(sql);
    if (!sql.startsWith(prefix)) return statement;
    return { ...statement, run: (...args) => {
      hit = true;
      if (side === "after") statement.run(...args);
      throw crash;
    } };
  });
  return () => hit;
}

describe("deployment stop write points (SQLite)", () => {
  it.each(fileEdges)("keeps the prior control row at a stop reservation interrupted %s", async edge => {
    const d = await deployment(), a = await d.boot();
    const fault = interruptFile(edge, (file, value) => file === a.file && value.stopReceipt !== undefined);
    await expect(stopAt(a)).rejects.toBe(crash);
    const id = fault.hit!.value.stopReceipt!.id;
    const landed = edge === "after rename";
    expect(a.snapshot().stopReceipt?.id).toBe(landed ? id : undefined);
    if (edge === "partial temp write") expect(() => JSON.parse(readFileSync(fault.hit!.temp, "utf8"))).toThrow(SyntaxError);
    a.discard();
    disk.fault = undefined;
    const b = await d.boot();
    expect(await b.row()).toBeUndefined();
    expect(await b.evidence(id)).toBeUndefined();
    expect(await b.ids("deployment.stop")).toEqual([]);
    if (landed) expect(() => b.stop.assertRunning()).toThrow(/stopped/);
    else expect(() => b.stop.assertRunning()).not.toThrow();
    await stopAt(b);
    expect(await b.row()).toMatchObject({ version: 1, mode: "stopped" });
    const ids = await b.ids("deployment.stop");
    expect(ids).toHaveLength(1);
    expect(ids.includes(id)).toBe(landed);
    if (landed) await expectRepublished(b, id, 1);
    else expect(await b.evidence(ids[0]!)).toBe(1);
  });

  it.each(fileEdges)("keeps the stop at a resume reservation interrupted %s", async edge => {
    const d = await deployment(), a = await d.boot();
    await stopAt(a);
    const fault = interruptFile(edge, (file, value) => file === a.file && value.resumeReceipt !== undefined);
    await expect(resumeAt(a)).rejects.toBe(crash);
    const id = fault.hit!.value.resumeReceipt!.id;
    const landed = edge === "after rename";
    expect(a.snapshot().resumeReceipt?.id).toBe(landed ? id : undefined);
    a.discard();
    disk.fault = undefined;
    const b = await d.boot();
    expect(await b.row()).toMatchObject({ version: 1, mode: "stopped" });
    expect(() => b.stop.assertRunning()).toThrow(/stopped/);
    expect(await b.ids("deployment.resume")).toEqual([]);
    expect(await b.evidence(id)).toBeUndefined();
    await resumeAt(b);
    expect(await b.row()).toMatchObject({ version: 2, mode: "running" });
    const ids = await b.ids("deployment.resume");
    expect(ids).toHaveLength(1);
    expect(ids.includes(id)).toBe(landed);
    expect(await b.evidence(ids[0]!)).toBe(2);
  });

  it.each(sides)("recovers a stop interrupted %s the control CAS commits", async side => {
    const d = await deployment(), a = await d.boot();
    const write = interruptCas(a, side);
    await expect(stopAt(a)).rejects.toBe(crash);
    const id = write.mock.calls[0]![0].operationId!;
    expect(a.snapshot().stopReceipt?.id).toBe(id);
    a.discard();
    const b = await d.boot();
    expect(() => b.stop.assertRunning()).toThrow(/stopped/);
    if (side === "before") {
      expect(await b.row()).toBeUndefined();
      expect(await b.evidence(id)).toBeUndefined();
      expect(await b.ids("deployment.stop")).toEqual([]);
      await stopAt(b);
    }
    expect(await b.row()).toMatchObject({ version: 1, mode: "stopped" });
    if (side === "before") await expectRepublished(b, id, 1);
    else expect(await b.evidence(id)).toBe(1);
    await expectReceipt(b, "deployment.stop", id);
  });

  it.each(sides)("recovers a resume interrupted %s the control CAS commits", async side => {
    const d = await deployment(), a = await d.boot();
    await stopAt(a);
    const write = interruptCas(a, side);
    await expect(resumeAt(a)).rejects.toBe(crash);
    const id = write.mock.calls[0]![0].operationId!;
    expect(a.snapshot().resumeReceipt?.id).toBe(id);
    a.discard();
    const b = await d.boot();
    if (side === "before") {
      expect(await b.row()).toMatchObject({ version: 1, mode: "stopped" });
      expect(() => b.stop.assertRunning()).toThrow(/stopped/);
      expect(await b.evidence(id)).toBeUndefined();
      expect(await b.ids("deployment.resume")).toEqual([]);
      await resumeAt(b);
    }
    expect(await b.row()).toMatchObject({ version: 2, mode: "running" });
    expect(() => b.stop.assertRunning()).not.toThrow();
    expect(await b.evidence(id)).toBe(2);
    await expectReceipt(b, "deployment.resume", id);
  });

  it("discards a failed resume reservation after another operation by the same actor advances the row", async () => {
    const d = await deployment(), a = await d.boot();
    await stopAt(a);
    const write = interruptCas(a, "before");
    await expect(resumeAt(a)).rejects.toBe(crash);
    const missed = write.mock.calls[0]![0].operationId!;
    a.discard();
    const peer = await d.boot("peer", false);
    // Same actor and same version; only the operation id distinguishes the writer.
    const landed = "peer-resume";
    expect(await peer.ledger.writeDeploymentControl({ ...write.mock.calls[0]![0], runtime: peer.runtime, operationId: landed }))
      .toEqual({ written: true, version: 2 });
    peer.discard();
    const b = await d.boot();
    expect(await b.row()).toMatchObject({ version: 2, mode: "running" });
    expect(b.snapshot().resumeReceipt).toBeUndefined();
    expect(await b.evidence(missed)).toBeUndefined();
    expect(await b.evidence(landed)).toBe(2);
    expect(await b.ids("deployment.resume")).toEqual([]);
  });

  const snapshotEdges = [
    ["published runtime record", (s: Snapshot) => s.version === 1 && s.stopReceipt !== undefined && s.stopReceipt.detail.cancelled === undefined],
    ["final stop detail", (s: Snapshot) => s.stopReceipt?.detail.cancelled === 0],
    ["stop receipt acknowledgement", (s: Snapshot) => s.version === 1 && s.stopReceipt === undefined],
    ["local resume clear with owed receipt", (s: Snapshot) => s.stopped === null && s.owedReceipts?.length === 1 && s.resumeReceipt === undefined],
    ["owed resume acknowledgement", (s: Snapshot) => s.stopped === null && s.resumeReceipt === undefined && s.owedReceipts === undefined]
  ] as const;
  it.each(snapshotEdges.flatMap(([name, matches], index) => edges.map(edge => ({ name, matches, index, edge }))))(
    "recovers $name interrupted $edge", async ({ matches, index, edge }) => {
      const d = await deployment(), a = await d.boot();
      const resume = index >= 3;
      const action = resume ? "deployment.resume" : "deployment.stop";
      if (resume) await stopAt(a);
      const prior = vi.spyOn(a.ledger, "writeDeploymentControl");
      const fault = interruptFile(edge, (file, value) => file === a.file && matches(value));
      const request = resume ? resumeAt(a) : stopAt(a);
      if (index === 4) await request; // Resume absorbs acknowledgement errors after the committed lift.
      else await expect(request).rejects.toBe(crash);
      expect(fault.hit).toBeDefined();
      const id = prior.mock.calls[0]![0].operationId!;
      if (index === 3) expect(fault.hit?.value.owedReceipts).toEqual([expect.objectContaining({ id, action })]);
      const ack = index === 2 || index === 4;
      expect(await a.ids(action)).toEqual(ack ? [id] : []);
      a.discard();
      disk.fault = undefined;
      const b = await d.boot();
      const version = resume ? 2 : 1;
      expect(await b.row()).toMatchObject({ version, mode: resume ? "running" : "stopped" });
      expect(await b.evidence(id)).toBe(version);
      await expectReceipt(b, action, id);
    }
  );

  it.each(edges)("keeps the runtime reservation when the shared snapshot is interrupted %s", async edge => {
    const d = await deployment(), a = await d.boot();
    const fault = interruptFile(edge, (file, value) => file === d.shared && value.stopped != null);
    await expect(stopAt(a)).rejects.toBe(crash);
    expect(fault.hit).toBeDefined();
    expect(a.stop.state().stopped).toMatchObject({ by: operator.by, cancelInFlight: false });
    const id = a.snapshot().stopReceipt!.id;
    a.discard();
    disk.fault = undefined;
    const b = await d.boot();
    expect(await b.row()).toBeUndefined();
    expect(() => b.stop.assertRunning()).toThrow(/stopped/);
    expect(await b.ids("deployment.stop")).toEqual([]);
    await stopAt(b);
    await expectRepublished(b, id, 1);
    await expectReceipt(b, "deployment.stop", id);
  });

  it.each((["published stop", "final stop detail", "resume clear"] as const).flatMap(point => edges.map(edge => ({ point, edge }))))(
    "recovers when the shared snapshot for $point is interrupted $edge", async ({ point, edge }) => {
      const d = await deployment(), a = await d.boot();
      const resume = point === "resume clear";
      if (resume) await stopAt(a);
      const write = vi.spyOn(a.ledger, "writeDeploymentControl");
      let publishedSnapshots = 0;
      const fault = interruptFile(edge, (file, value) => file === d.shared && (resume ? value.stopped === null :
        value.version === 1 && ++publishedSnapshots === (point === "published stop" ? 1 : 2)));
      await expect((resume ? resumeAt : stopAt)(a)).rejects.toBe(crash);
      expect(fault.hit).toBeDefined();
      const id = write.mock.calls[0]![0].operationId!;
      a.discard();
      disk.fault = undefined;
      const b = await d.boot();
      const version = resume ? 2 : 1;
      expect(await b.row()).toMatchObject({ version, mode: resume ? "running" : "stopped" });
      expect(await b.evidence(id)).toBe(version);
      await expectReceipt(b, resume ? "deployment.resume" : "deployment.stop", id);
    });

  const auditEdges = ["before INSERT", "after INSERT", "before append", "after append commit"] as const;
  it.each((["deployment.stop", "deployment.resume"] as const).flatMap(action => auditEdges.map(edge => ({ action, edge }))))(
    "replays $action interrupted $edge exactly once", async ({ action, edge }) => {
      const d = await deployment(), a = await d.boot();
      const resume = action === "deployment.resume";
      if (resume) await stopAt(a);
      const insert = StudioAuditFile.prototype.insert;
      const append = a.log.append.bind(a.log);
      const hit = edge.endsWith("INSERT")
        ? vi.spyOn(StudioAuditFile.prototype, "insert").mockImplementationOnce(function (this: StudioAuditFile, row) {
          if (edge === "after INSERT") insert.call(this, row);
          throw crash;
        })
        : vi.spyOn(a.log, "append").mockImplementationOnce(async (...args) => {
          if (edge === "after append commit") await append(...args);
          throw crash;
        });
      if (resume) await resumeAt(a);
      else await expect(stopAt(a)).rejects.toBe(crash);
      expect(hit).toHaveBeenCalledTimes(1);
      hit.mockRestore();
      const snapshot = a.snapshot(), id = (resume ? snapshot.owedReceipts?.[0] : snapshot.stopReceipt)!.id;
      expect(await a.ids(action)).toEqual(edge === "after append commit" ? [id] : []);
      a.discard();
      const b = await d.boot();
      expect(await b.row()).toMatchObject({ version: resume ? 2 : 1, mode: resume ? "running" : "stopped" });
      await expectReceipt(b, action, id);
      b.discard();
      const c = await d.boot();
      await c.stop.readState();
      expect(await c.ids(action)).toEqual([id]);
    }
  );

  it.each((["adopter record", "legacy marker"] as const).flatMap(point => edges.map(edge => ({ point, edge }))))(
    "replays an owed receipt when migration is interrupted at the $point $edge", async ({ point, edge }) => {
      const d = await deployment();
      const legacyLog = await StudioReceiptLog.open(d.audit, clock);
      cleanups.push(() => legacyLog.close());
      const legacyStop = StudioDeploymentStop.open(d.location, legacyLog, clock);
      await legacyStop.stop(operator);
      const append = vi.spyOn(legacyLog, "append").mockRejectedValueOnce(crash);
      await legacyStop.resume(operator);
      const id = append.mock.calls[0]![0].id!;
      expect(JSON.parse(readFileSync(d.shared, "utf8"))).toMatchObject({ stopped: null, owedReceipts: [{ id }] });
      legacyLog.close();

      const a = await d.boot("adopter", false);
      const fault = interruptFile(edge, (file, value) => point === "adopter record"
        ? file === a.file && value.owedReceipts?.some(row => row.id === id) === true
        : file === d.shared && value.runtimeReceipts === true);
      await expect(a.startup()).rejects.toBe(crash);
      expect(fault.hit).toBeDefined();
      expect(await a.ids("deployment.resume")).toEqual([]);
      a.discard();
      disk.fault = undefined;
      const b = await d.boot("replacement");
      expect(await b.row()).toBeUndefined();
      expect(() => b.stop.assertRunning()).not.toThrow();
      await expectReceipt(b, "deployment.resume", id);
      b.discard();
      const c = await d.boot("adopter");
      expect(await c.ids("deployment.resume")).toEqual([id]);
    });

  it.each(edges)("recovers a committed bound resume when its adopter record is interrupted %s", async edge => {
    const d = await deployment(), a = await d.boot();
    await stopAt(a);
    const write = interruptCas(a, "after");
    await expect(resumeAt(a)).rejects.toBe(crash);
    const id = write.mock.calls[0]![0].operationId!;
    a.discard();
    const adopter = await d.boot("adopter", false);
    const fault = interruptFile(edge, (file) => file === adopter.file);
    await expect(adopter.startup()).rejects.toBe(crash);
    expect(fault.hit).toBeDefined();
    expect(await adopter.ids("deployment.resume")).toEqual([]);
    adopter.discard();
    disk.fault = undefined;
    const b = await d.boot("replacement");
    expect(await b.row()).toMatchObject({ version: 2, mode: "running" });
    expect(() => b.stop.assertRunning()).not.toThrow();
    expect(await b.evidence(id)).toBe(2);
    await expectReceipt(b, "deployment.resume", id);
  });

  const cancellationStages = ["enrollment", "receipt payload", "settlement"] as const;
  it.each(cancellationStages.flatMap(stage => edges.map(edge => ({ stage, edge }))))(
    "recovers an emergency cancellation interrupted at $stage $edge", async ({ stage, edge }) => {
      const d = await deployment(), a = await d.boot();
      const id = "queued-at-stop";
      const bindEffects = (b: Boot) => {
        const registry = new StudioRunRegistry();
        bindStudioDeploymentStop({ devStore: b.store, controls: { deploymentStop: b.stop, receipts: b.log },
          reads: { registry }, executions: new Map() } as unknown as StudioServerState, async runId => {
          await cancelStudioRun({ registry, index: b.store.runStore.index, runs: b.store.runs }, runId);
          return { id: runId, status: "cancelled", threadId: null } as StudioRunView;
        });
        return Promise.all([...registry.completions]);
      };
      const workflow = { id: "empty", name: "Empty", nodes: [], edges: [] };
      a.store.index.queue({ id, workflowId: workflow.id, workflow, createdAt: clock().toISOString(), input: { input: {} } });
      await bindEffects(a);
      const fault = interruptFile(edge, (file, value) => {
        const record = value.cancellations?.find(row => row.runId === id);
        return file === d.shared && record !== undefined && (stage === "settlement"
          ? record.settled : !record.settled && (record.receipt !== undefined) === (stage === "receipt payload"));
      });
      await expect(a.stop.stop({ ...operator, cancelInFlight: true })).rejects.toThrow();
      const receiptId = fault.hit!.value.cancellations!.find(row => row.runId === id)!.receiptId;
      expect(a.store.index.get(id)?.status).toBe(stage === "enrollment" ? "queued" : "cancelled");
      const cancellationIds = async (b: Boot) => (await b.log.list()).receipts.filter(r => r.action === "run.cancel" && r.runId === id).map(r => r.id);
      expect(await cancellationIds(a)).toEqual(stage === "settlement" ? [receiptId] : []);
      a.discard();
      disk.fault = undefined;
      const b = await d.boot();
      await bindEffects(b);
      expect(await b.row()).toMatchObject({ version: 1, mode: "emergency" });
      expect(b.store.index.get(id)?.status).toBe("cancelled");
      const receipts = await cancellationIds(b);
      expect(receipts).toHaveLength(1);
      expect(receipts[0] === receiptId).toBe(stage !== "enrollment" || edge === "after rename");
      expect(b.stop.pendingCancellations()).toEqual([]);
      expect(await b.log.verify()).toMatchObject({ ok: true });
    });

  it.each((["enroll", "settle"] as const).flatMap(operation => (["before statement", "after statement", "after commit"] as const)
    .map(point => ({ operation, point }))))("recovers a shared cancellation $operation interrupted $point", async ({ operation, point }) => {
    const d = await deployment(), a = await d.boot();
    await a.stop.stop({ ...operator, cancelInFlight: true });
    const key = { deploymentId: a.runtime.deploymentId, runId: "running-at-stop", attemptId: "first-attempt", receiptId: "reserved-cancel" };
    const enroll = (b: Boot, receiptId = key.receiptId) => b.ledger.enrollStopCancellation({ ...key, receiptId, runtime: b.runtime });
    const settle = (b: Boot) => b.ledger.settleStopCancellation({ ...key, runtime: b.runtime });
    if (operation === "settle") await enroll(a);
    const prefix = operation === "settle" ? "UPDATE studio_stop_cancellations SET state" : "INSERT INTO studio_stop_cancellations ";
    const perform = operation === "settle" ? settle : enroll;
    if (point === "after commit") {
      if (operation === "settle") {
        const write = a.ledger.settleStopCancellation.bind(a.ledger);
        vi.spyOn(a.ledger, "settleStopCancellation").mockImplementationOnce(async input => { await write(input); throw crash; });
      } else {
        const write = a.ledger.enrollStopCancellation.bind(a.ledger);
        vi.spyOn(a.ledger, "enrollStopCancellation").mockImplementationOnce(async input => { await write(input); throw crash; });
      }
    } else {
      const hit = interruptStatement(a, prefix, point === "before statement" ? "before" : "after");
      await expect(perform(a)).rejects.toBe(crash);
      expect(hit()).toBe(true);
    }
    if (point === "after commit") await expect(perform(a)).rejects.toBe(crash);
    a.discard();
    const b = await d.boot();
    const committed = point === "after commit";
    const pending = (operation === "enroll") === committed;
    expect(await b.row()).toMatchObject({ version: 1, mode: "emergency" });
    const { deploymentId, runId, attemptId, receiptId } = key;
    expect(await b.ledger.pendingStopCancellations(deploymentId)).toEqual(pending ? [{ deploymentId, runId, attemptId, receiptId }] : []);
    if (operation === "enroll") expect(await enroll(b)).toMatchObject({ enrolled: !committed, receiptId, state: "pending" });
    expect(await settle(b)).toBe(operation === "enroll" || !committed);
    expect(await enroll(b, "replacement-cancel")).toEqual({ enrolled: false, receiptId, state: "settled" });
  });

  const tables = ["studio_deployment_control", "studio_deployment_control_writes"] as const;
  it.each((["stop", "resume"] as const).flatMap(operation => tables.flatMap(table => sides.map(side => ({ operation, table, side })))))(
    "rolls back the $operation interrupted $side the SQLite INSERT into $table", async ({ operation, table, side }) => {
      const d = await deployment(), a = await d.boot();
      const resume = operation === "resume";
      const perform = resume ? resumeAt : stopAt;
      const action = resume ? "deployment.resume" : "deployment.stop";
      if (resume) await stopAt(a);
      const hit = interruptStatement(a, `INSERT INTO ${table} (`, side);
      await expect(perform(a)).rejects.toBe(crash);
      expect(hit()).toBe(true);
      const snapshot = a.snapshot(), id = (resume ? snapshot.resumeReceipt : snapshot.stopReceipt)!.id;
      a.discard();
      const b = await d.boot();
      if (resume) expect(await b.row()).toMatchObject({ version: 1, mode: "stopped" });
      else expect(await b.row()).toBeUndefined();
      expect(await b.evidence(id)).toBeUndefined();
      expect(await b.ids(action)).toEqual([]);
      await perform(b);
      const version = resume ? 2 : 1;
      expect(await b.row()).toMatchObject({ version, mode: resume ? "running" : "stopped" });
      if (resume) expect(await b.evidence(id)).toBe(version);
      else await expectRepublished(b, id, version);
      await expectReceipt(b, action, id);
    }
  );
});

it.each(["initial stop", "emergency escalation"] as const)("does not credit a reserved %s before its shared control write on a rotated boot", async operation => {
  const d = await deployment(), a = await d.boot();
  const escalation = operation === "emergency escalation";
  if (escalation) await stopAt(a);
  const priorIds = await a.ids("deployment.stop");
  const write = interruptCas(a, "before");
  await expect(a.stop.stop({ ...operator, cancelInFlight: escalation })).rejects.toBe(crash);
  const id = a.snapshot().stopReceipt!.id;
  expect(write.mock.calls[0]![0].operationId).toBe(id);
  expect(await a.ids("deployment.stop")).toEqual(priorIds);
  a.discard();

  const b = await d.boot("replacement");
  await b.stop.readState();
  await new Promise<void>(resolve => setImmediate(resolve));
  if (escalation) expect(await b.row()).toMatchObject({ version: 1, mode: "stopped" });
  else expect(await b.row()).toBeUndefined();
  expect(await b.evidence(id)).toBeUndefined();
  expect(await b.ids("deployment.stop")).toEqual(priorIds);
  await b.stop.stop({ ...operator, cancelInFlight: escalation });
  expect(await b.row()).toMatchObject({ version: escalation ? 2 : 1, mode: escalation ? "emergency" : "stopped" });
  await expectRepublished(b, id, escalation ? 2 : 1);
  expect(await b.ids("deployment.stop")).toEqual([id, ...priorIds]);
});

it("publishes with fresh evidence and keeps the adopted receipt even if a peer already stopped the deployment", async () => {
  const d = await deployment(), a = await d.boot(), peer = await d.boot("peer");
  interruptCas(a, "before");
  await expect(stopAt(a)).rejects.toBe(crash);
  const id = a.snapshot().stopReceipt!.id;
  a.discard();
  await peer.stop.stop({ by: "peer" });
  const priorIds = await peer.ids("deployment.stop");

  const b = await d.boot("replacement");
  expect(await b.evidence(id)).toBeUndefined();
  expect(await b.ids("deployment.stop")).toEqual(priorIds);
  await stopAt(b);
  expect(await b.row()).toMatchObject({ version: 2, mode: "stopped", actor: operator.by });
  await expectRepublished(b, id, 2);
  expect(await b.ids("deployment.stop")).toEqual([id, ...priorIds]);
});

it.each(sides)("recovers a distinct reserved stop interrupted %s its shared write", async side => {
  const d = await deployment(), a = await d.boot(), b = await d.boot("replacement");
  await stopAt(b);
  const priorIds = await b.ids("deployment.stop");
  interruptCas(a, side);
  await expect(a.stop.stop({ ...operator, cancelInFlight: true })).rejects.toBe(crash);
  const source = a.snapshot(), id = source.stopReceipt!.id;
  await a.ledger.ownership.revoke(a.runtime, 1);
  a.discard();
  b.discard();

  const c = await d.boot(b.runtime.runtimeId);
  expect(c.snapshot()).toMatchObject({ version: 1, stopped: { cancelInFlight: false } });
  if (side === "before") {
    await c.stop.readState();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await c.evidence(id)).toBeUndefined();
    expect(await c.ids("deployment.stop")).toEqual(priorIds);
    expect(a.snapshot()).toEqual(source);
  } else {
    expect(await c.evidence(id)).toBe(2);
    await vi.waitFor(async () => expect(await c.ids("deployment.stop")).toEqual([id, ...priorIds]));
    expect(() => a.snapshot()).toThrow(/ENOENT/);
  }
});
