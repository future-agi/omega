import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildSynthesisReceipt,
  createDissentRegister,
  type DissentRegister,
  type SocietyEvent
} from "./harness-os-society-scheduler.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";

const societyId = "soc-dissent-persist-order";
const veto = {
  id: "veto-1",
  raisedBy: { id: "worker-1" },
  targetClaim: "the release is ready",
  grounds: "the rollback check failed",
  severity: "veto-request" as const
};
const resolution = {
  how: "rollback fixed and checked",
  byIntegrator: { id: "integrator-1" }
};
const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-dissent-persist-order-"));
  tmpDirs.push(dir);
  const filePath = path.join(dir, "dissent.jsonl");
  const events: SocietyEvent[] = [];
  const register = createDissentRegister({ societyId, filePath, onEvent: (event) => events.push(event) });
  return {
    register,
    filePath,
    events,
    reopen: () => createDissentRegister({ societyId, filePath })
  };
}

function synthesize(register: DissentRegister) {
  return buildSynthesisReceipt({
    societyId,
    integrator: resolution.byIntegrator,
    synthesis: { text: "ship the release" },
    register
  });
}

describe.each(["EROFS", "ENOSPC"] as const)("dissent append failure: %s", (code) => {
  function expectAppendFailure(mutate: () => unknown): void {
    const error = Object.assign(new Error(`dissent append failed: ${code}`), { code });
    const fail = () => { throw error; };
    // Fail before any bytes are written; partial-tail recovery is a separate concern.
    const overrides = code === "EROFS" ? { openSync: fail } : { writeSync: fail };
    expect(() => runWithPersistenceSyncIoForTest(overrides, mutate)).toThrowError(error);
  }

  it("keeps a failed resolution open in both live views and replay", () => {
    const { register, filePath, events, reopen } = fixture();
    const raised = register.raise(veto);
    const before = readFileSync(filePath, "utf8");

    expectAppendFailure(() => register.resolve(veto.id, resolution));

    expect(register.listOpen()).toEqual([raised]);
    expect(register.openVetoRequests()).toEqual([raised]);
    expect(register.get(veto.id)).toBe(raised);
    expect(register.list({ status: "resolved" })).toEqual([]);
    expect(readFileSync(filePath, "utf8")).toBe(before);
    expect(reopen().listOpen()).toEqual([raised]);
    expect(reopen().openVetoRequests()).toEqual([raised]);
    expect(events.map((event) => event.payload?.action)).toEqual(["raise"]);
  });

  it("still blocks synthesis after the caller catches a failed resolution", () => {
    const { register } = fixture();
    register.raise(veto);
    expectAppendFailure(() => register.resolve(veto.id, resolution));

    expect(() => synthesize(register)).toThrowError(expect.objectContaining({
      code: "UNADDRESSED_DISSENT",
      details: { dissentIds: [veto.id], severities: ["veto-request"] }
    }));
  });

  it("allows the same resolution to retry once persistence recovers", () => {
    const { register, filePath, events, reopen } = fixture();
    register.raise(veto);
    expectAppendFailure(() => register.resolve(veto.id, resolution));

    expect(() => register.resolve(veto.id, resolution)).not.toThrow();

    const resolved = register.get(veto.id);
    expect(resolved).toMatchObject({ status: "resolved", resolution: { how: resolution.how } });
    expect(register.listOpen()).toEqual([]);
    expect(register.openVetoRequests()).toEqual([]);
    expect(reopen().get(veto.id)).toEqual(resolved);
    expect(readFileSync(filePath, "utf8").trim().split("\n")).toHaveLength(2);
    expect(events.map((event) => event.payload?.action)).toEqual(["raise", "resolve"]);
    expect(() => synthesize(register)).not.toThrow();
  });

  it("does not expose a raised veto when its append fails", () => {
    const { register, events, reopen } = fixture();
    expectAppendFailure(() => register.raise(veto));

    expect(register.get(veto.id)).toBeUndefined();
    expect(register.list()).toEqual([]);
    expect(register.listOpen()).toEqual([]);
    expect(register.openVetoRequests()).toEqual([]);
    expect(reopen().list()).toEqual([]);
    expect(events).toEqual([]);
  });

  it("allows the same raise id to retry once persistence recovers", () => {
    const { register, filePath, events, reopen } = fixture();
    expectAppendFailure(() => register.raise(veto));

    expect(() => register.raise(veto)).not.toThrow();

    const raised = register.get(veto.id);
    expect(raised).toMatchObject({ id: veto.id, status: "open" });
    expect(register.listOpen()).toEqual([raised]);
    expect(register.openVetoRequests()).toEqual([raised]);
    expect(reopen().list()).toEqual([raised]);
    expect(readFileSync(filePath, "utf8").trim().split("\n")).toHaveLength(1);
    expect(events.map((event) => event.payload?.action)).toEqual(["raise"]);
    expect(() => synthesize(register)).toThrowError(expect.objectContaining({ code: "UNADDRESSED_DISSENT" }));
  });
});
