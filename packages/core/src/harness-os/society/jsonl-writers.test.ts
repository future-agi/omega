import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDissentRegister } from "./dissent.js";
import { createDurableSociety, loadDurableSociety, readSocietyLedger } from "../runtime/society-persistence.js";
import { createSocietyScheduler } from "./scheduler.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function dir(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-jsonl-writers-"));
  roots.push(root);
  return root;
}
const raiser = { id: "member-a", kind: "agent", status: "stopped" } as const;
const integrator = { id: "integrator", kind: "agent", status: "stopped" } as const;

describe("separate dissent register handles on one log", () => {
  it("jsonl writers: a second handle sees a veto-request another handle raised after it opened", () => {
    const filePath = path.join(dir(), "dissent.jsonl");
    const first = createDissentRegister({ societyId: "s", filePath });
    const second = createDissentRegister({ societyId: "s", filePath });
    const veto = second.raise({ raisedBy: raiser, targetClaim: "ship it", grounds: "unsafe", severity: "veto-request" });
    expect(first.openVetoRequests().map((record) => record.id)).toEqual([veto.id]);
    expect(first.get(veto.id)?.status).toBe("open");
  });

  it("jsonl writers: a handle resolves a dissent another handle raised, and the other sees it resolved", () => {
    const filePath = path.join(dir(), "dissent.jsonl");
    const first = createDissentRegister({ societyId: "s", filePath });
    const second = createDissentRegister({ societyId: "s", filePath });
    const veto = second.raise({ raisedBy: raiser, targetClaim: "ship it", grounds: "unsafe", severity: "veto-request" });
    first.resolve(veto.id, { how: "fixed", byIntegrator: integrator });
    expect(second.openVetoRequests()).toEqual([]);
    expect(second.get(veto.id)?.status).toBe("resolved");
  });

  it("jsonl writers: a duplicate dissent id raised through another handle is refused", () => {
    const filePath = path.join(dir(), "dissent.jsonl");
    const first = createDissentRegister({ societyId: "s", filePath });
    const second = createDissentRegister({ societyId: "s", filePath });
    first.raise({ id: "d1", raisedBy: raiser, targetClaim: "claim", grounds: "g", severity: "objection" });
    expect(() => second.raise({ id: "d1", raisedBy: raiser, targetClaim: "claim", grounds: "g", severity: "objection" })).toThrow(/already exists/);
  });
});

describe("independent durable societies on one pair of files", () => {
  function open(root: string, nowIso: () => string) {
    return loadDurableSociety({ societyId: "soc", ledgerPath: path.join(root, "soc.jsonl"), snapshotPath: path.join(root, "soc.snapshot.json"), nowIso });
  }
  it("jsonl writers: a scheduler holding stale state refuses to overwrite the other's ledger and snapshot", () => {
    const root = dir();
    const nowIso = () => "2026-11-19T00:00:00.000Z";
    const first = open(root, nowIso);
    const second = open(root, nowIso);
    first.spawn({ process: { id: "m1" }, role: "worker" });
    const before = readFileSync(path.join(root, "soc.snapshot.json"), "utf8");
    expect(() => second.spawn({ process: { id: "m2" }, role: "worker" })).toThrow(/stale/i);
    expect(readFileSync(path.join(root, "soc.snapshot.json"), "utf8")).toBe(before);
    expect(readSocietyLedger(path.join(root, "soc.jsonl")).length).toBe(first.getLedger().length);
  });

  it("jsonl writers: a scheduler reopened after the other wrote carries on from the shared state", () => {
    const root = dir();
    const nowIso = () => "2026-11-19T00:00:00.000Z";
    const first = open(root, nowIso);
    first.spawn({ process: { id: "m1" }, role: "worker" });
    const second = open(root, nowIso);
    second.spawn({ process: { id: "m2" }, role: "worker" });
    const ledger = readSocietyLedger(path.join(root, "soc.jsonl"));
    expect(ledger.length).toBe(second.getLedger().length);
    expect(new Set(ledger.map((event) => event.seq)).size).toBe(ledger.length);
  });

  it("jsonl writers: a stale scheduler's call that adds no event leaves the newer snapshot alone", () => {
    const root = dir();
    const nowIso = () => "2026-11-19T00:00:00.000Z";
    const first = open(root, nowIso);
    const second = open(root, nowIso);
    first.spawn({ process: { id: "m1" }, role: "worker" });
    const before = readFileSync(path.join(root, "soc.snapshot.json"), "utf8");
    expect(() => second.detectBreaches()).toThrow(/stale/i);
    expect(readFileSync(path.join(root, "soc.snapshot.json"), "utf8")).toBe(before);
    expect(open(root, nowIso).listMembers().map((member) => member.process.id)).toEqual(["m1"]);
  });

  it("jsonl writers: schedulers with one deterministic id sequence still see each other as stale", () => {
    const root = dir();
    const ledgerPath = path.join(root, "soc.jsonl");
    const snapshotPath = path.join(root, "soc.snapshot.json");
    const nowIso = () => "2026-11-19T00:00:00.000Z";
    const counter = () => { let n = 0; return () => `id-${(n += 1)}`; };
    const first = createDurableSociety(createSocietyScheduler({ societyId: "soc", nowIso, idGen: counter() }), ledgerPath, snapshotPath);
    const second = createDurableSociety(createSocietyScheduler({ societyId: "soc", nowIso, idGen: counter() }), ledgerPath, snapshotPath);
    first.spawn({ process: { id: "m1" }, role: "worker" });
    const before = readFileSync(snapshotPath, "utf8");
    expect(() => second.spawn({ process: { id: "m2" }, role: "worker" })).toThrow(/stale/i);
    expect(readFileSync(snapshotPath, "utf8")).toBe(before);
    expect(readSocietyLedger(ledgerPath).length).toBe(first.getLedger().length);
  });

  it("jsonl writers: a society reopened after a crash between its ledger append and its snapshot write keeps writing", () => {
    const root = dir();
    const snapshotPath = path.join(root, "soc.snapshot.json");
    const nowIso = () => "2026-11-19T00:00:00.000Z";
    const first = open(root, nowIso);
    first.spawn({ process: { id: "m1" }, role: "worker" });
    const olderSnapshot = readFileSync(snapshotPath, "utf8");
    first.spawn({ process: { id: "m2" }, role: "worker" });
    // The second change reached the ledger, but its snapshot write never happened.
    writeFileSync(snapshotPath, olderSnapshot);
    const reopened = open(root, nowIso);
    expect(() => reopened.spawn({ process: { id: "m3" }, role: "worker" })).not.toThrow();
    expect(open(root, nowIso).listMembers().map((member) => member.process.id)).toEqual(["m1", "m3"]);
  });
});
