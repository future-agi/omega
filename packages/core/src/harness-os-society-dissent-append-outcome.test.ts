import { closeSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeSync } from "node:fs";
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

const societyId = "soc-dissent-append-outcome";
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
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-dissent-append-outcome-"));
  tmpDirs.push(dir);
  const filePath = path.join(dir, "dissent.jsonl");
  const events: SocietyEvent[] = [];
  const register = createDissentRegister({ societyId, filePath, onEvent: (event) => events.push(event) });
  return { register, filePath, events, reopen: () => createDissentRegister({ societyId, filePath }) };
}

function synthesize(register: DissentRegister) {
  return buildSynthesisReceipt({
    societyId,
    integrator: resolution.byIntegrator,
    synthesis: { text: "ship the release" },
    register
  });
}

function expectSameError(run: () => unknown, error: Error) {
  let thrown: unknown;
  try { run(); } catch (caught) { thrown = caught; }
  expect(thrown).toBe(error);
}

function failBeforeWrite(run: () => unknown) {
  const error = Object.assign(new Error("zero-byte append failure"), { code: "ENOSPC" });
  expectSameError(() => runWithPersistenceSyncIoForTest({ writeSync: () => { throw error; } }, run), error);
}

function expectBlocked(register: DissentRegister) {
  expect(() => synthesize(register)).toThrowError(expect.objectContaining({ code: "UNADDRESSED_DISSENT" }));
}

describe.each(["closeSync", "writeSync"] as const)("dissent complete-record error at %s", (operation) => {
  function failAfterWrite(run: () => unknown) {
    const error = Object.assign(new Error(`post-write ${operation} failure`), { code: "EIO" });
    const overrides = operation === "closeSync"
      ? { closeSync: (fd: number) => { closeSync(fd); throw error; } }
      : { writeSync: (fd: number, data: Buffer, offset: number, length: number) => {
          let written = 0;
          while (written < length) {
            const count = writeSync(fd, data, offset + written, length - written);
            if (count <= 0) throw new Error("fixture write made no progress");
            written += count;
          }
          throw error;
        } };
    expectSameError(() => runWithPersistenceSyncIoForTest(overrides, run), error);
  }

  it("keeps a logged veto visible when a no-byte raise retry writes then throws", () => {
    const { register, filePath, events, reopen } = fixture();
    failBeforeWrite(() => register.raise(veto));
    // Product-base red: a zero-byte failed raise must not reserve this id.
    expect(register.get(veto.id)).toBeUndefined();
    expect(register.list()).toEqual([]);

    failAfterWrite(() => register.raise(veto));

    const logged = reopen().get(veto.id);
    expect(logged).toMatchObject({ id: veto.id, status: "open" });
    // Round-1 red: a complete logged veto must not disappear from the live gate.
    expect(register.get(veto.id)).toEqual(logged);
    expect(register.listOpen()).toEqual([logged]);
    expect(register.openVetoRequests()).toEqual([logged]);
    expectBlocked(register);
    expectBlocked(reopen());
    expect(events).toEqual([]);

    const beforeRetry = readFileSync(filePath, "utf8");
    expect(() => register.raise({ ...veto, grounds: "a changed retry must not replace the logged grounds" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(readFileSync(filePath, "utf8")).toBe(beforeRetry);
    expect(beforeRetry.trim().split("\n")).toHaveLength(1);
    expect(register.list()).toEqual(reopen().list());
    expect(events).toEqual([]);

    register.resolve(veto.id, resolution);
    expect(register.listOpen()).toEqual([]);
    expect(register.list()).toEqual(reopen().list());
    expect(() => synthesize(register)).not.toThrow();
    expect(events.map((event) => event.payload?.action)).toEqual(["resolve"]);
  });

  it("reconciles a complete resolution after a no-byte resolution retry writes then throws", () => {
    const { register, filePath, events, reopen } = fixture();
    const raised = register.raise(veto);
    failBeforeWrite(() => register.resolve(veto.id, resolution));
    // Product-base red: the veto must remain open after a zero-byte resolution failure.
    expect(register.get(veto.id)).toBe(raised);
    expectBlocked(register);

    failAfterWrite(() => register.resolve(veto.id, resolution));

    const logged = reopen().get(veto.id);
    expect(logged).toMatchObject({ status: "resolved", resolution: { how: resolution.how } });
    expect(register.get(veto.id)).toEqual(logged);
    expect(register.listOpen()).toEqual([]);
    expect(register.openVetoRequests()).toEqual([]);
    expect(() => synthesize(register)).not.toThrow();
    const beforeRetry = readFileSync(filePath, "utf8");
    expect(() => register.resolve(veto.id, { ...resolution, how: "changed retry" }))
      .toThrowError(expect.objectContaining({ code: "DISSENT_ALREADY_RESOLVED" }));
    expect(readFileSync(filePath, "utf8")).toBe(beforeRetry);
    expect(beforeRetry.trim().split("\n")).toHaveLength(2);
    expect(events.map((event) => event.payload?.action)).toEqual(["raise"]);
  });
});

describe.each(["raise", "resolve"] as const)("dissent recovery read failure after %s", (operation) => {
  it("preserves the append error and refuses state access until replay is possible", () => {
    const { register, filePath, events, reopen } = fixture();
    const mutate = () => operation === "raise" ? register.raise(veto) : register.resolve(veto.id, resolution);
    if (operation === "resolve") register.raise(veto);
    failBeforeWrite(mutate);
    // Preserve the zero-byte correction before exercising the indeterminate retry.
    expect(register.get(veto.id)?.status).toBe(operation === "raise" ? undefined : "open");

    const error = Object.assign(new Error("close failed after writing"), { code: "EIO" });
    const savedPath = `${filePath}.saved`;
    expectSameError(() => runWithPersistenceSyncIoForTest({
      closeSync: (fd) => {
        closeSync(fd);
        renameSync(filePath, savedPath);
        mkdirSync(filePath); // Deterministic replay read failure; the complete log is retained.
        throw error;
      }
    }, mutate), error);

    const readsAndMutations = [
      () => register.get(veto.id),
      () => register.list(),
      () => register.listOpen(),
      () => register.openVetoRequests(),
      () => register.contradictions(),
      () => synthesize(register),
      () => register.raise({ ...veto, id: "another-veto" }),
      () => register.resolve(veto.id, resolution)
    ];
    for (const run of readsAndMutations) expectSameError(run, error);
    expect(register.getSocietyId()).toBe(societyId);

    rmdirSync(filePath);
    renameSync(savedPath, filePath);
    expect(register.list()).toEqual(reopen().list());
    if (operation === "raise") {
      expect(register.openVetoRequests().map((record) => record.id)).toEqual([veto.id]);
      expectBlocked(register);
      expect(() => register.raise(veto)).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
      expect(events).toEqual([]);
    } else {
      expect(register.listOpen()).toEqual([]);
      expect(() => synthesize(register)).not.toThrow();
      expect(() => register.resolve(veto.id, resolution))
        .toThrowError(expect.objectContaining({ code: "DISSENT_ALREADY_RESOLVED" }));
      expect(events.map((event) => event.payload?.action)).toEqual(["raise"]);
    }
    expect(readFileSync(filePath, "utf8").trim().split("\n"))
      .toHaveLength(operation === "raise" ? 1 : 2);
  });
});
