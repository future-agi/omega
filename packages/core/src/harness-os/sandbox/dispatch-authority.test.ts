import { describe, expect, it } from "vitest";

async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Dispatch authority fixture deadline exceeded.")), 2_000);
  })]); } finally { if (timer !== undefined) clearTimeout(timer); }
}
import { dispatchAuthorityPermits, runOutsideDispatchAuthority, runUnguarded, runWithDispatchAuthority } from "./dispatch-authority.js";

// F5-R6-001 / F5-R6-TESTS-001: a control's dispatch authority never leaks into work that caller-supplied code schedules,
// and an unguarded operation never inherits another control's veto.
describe("dispatch authority isolation", () => {
  it("F7-MECH-001 work scheduled outside the store inherits no decision", async () => {
    const seen: boolean[] = [];
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const scheduled = runWithDispatchAuthority(() => false, () => runOutsideDispatchAuthority(() => new Promise<void>(resolve => {
      setImmediate(() => { void gate.then(() => { seen.push(dispatchAuthorityPermits()); resolve(); }); });
    })));
    expect(runWithDispatchAuthority(() => false, () => dispatchAuthorityPermits()), "F7 a refusing store refuses inside the operation").toBe(false);
    release(); await deadline(scheduled);
    expect(seen.length === 1 && seen[0] === true, "F7 a continuation created outside the store sees no refused authority").toBe(true);
  });

  it("F7-MECH-002 a continuation in a still-live operation keeps its decision", async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let permitted: boolean | undefined;
    const scheduled = runWithDispatchAuthority(() => false, () => new Promise<void>(resolve => {
      setImmediate(() => { void gate.then(() => { permitted = dispatchAuthorityPermits(); resolve(); }); });
    }));
    release(); await deadline(scheduled);
    expect(permitted === false, "F7 control (documents why assertions must run outside the store)").toBe(true);
  });

  it("F7-MECH-003 an unguarded operation replaces an inherited refusal", () => {
    const inner = runWithDispatchAuthority(() => false, () => runUnguarded(() => dispatchAuthorityPermits()));
    expect(inner === true && dispatchAuthorityPermits() === true, "F7 unguarded work never takes another control's veto").toBe(true);
  });
});


it.each([{ id: "F8-EXPIRE-SYNC", mode: "sync" }, { id: "F8-EXPIRE-ASYNC", mode: "async" },
  { id: "F8-EXPIRE-THENABLE", mode: "thenable" }, { id: "F8-EXPIRE-REJECT", mode: "reject" },
  { id: "F8-EXPIRE-THROW", mode: "throw" }])("$id", async row => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let scheduled: Promise<boolean> | undefined; let checks = 0; let immediate: boolean | undefined;
  try {
    const result = runWithDispatchAuthority(() => { checks++; return false; }, () => {
      scheduled = new Promise<boolean>(resolve => { setImmediate(() => { void gate.then(() => resolve(dispatchAuthorityPermits())); }); });
      immediate = dispatchAuthorityPermits();
      if (row.mode === "throw") throw undefined;
      if (row.mode === "reject") return Promise.reject(undefined);
      if (row.mode === "async") return Promise.resolve("fixture");
      if (row.mode === "thenable") {
        const thenable: PromiseLike<string> = { then(onfulfilled, onrejected) { return Promise.resolve("fixture").then(onfulfilled, onrejected); } };
        return thenable;
      }
      return "fixture";
    });
    await deadline(Promise.resolve(result));
  } catch { /* The throwing/rejecting shapes must expire too. */ }
  release();
  expect(scheduled !== undefined && await deadline(scheduled), "F8 work inherited from a completed control is permitted").toBe(true);
  expect(immediate === false && checks === 1, "F8 a live decision checks once and expired work never calls it again").toBe(true);
});


it("F8-THENABLE-LIVE-001", async () => {
  let permitted: boolean | undefined;
  const thenable: PromiseLike<string> = {
    then(onfulfilled, onrejected) {
      permitted = dispatchAuthorityPermits();
      return Promise.resolve("fixture").then(onfulfilled, onrejected);
    },
  };
  await deadline(Promise.resolve(runWithDispatchAuthority(() => false, () => thenable)));
  expect(permitted === false && dispatchAuthorityPermits(),
    "F8 thenable assimilation stays guarded until its own operation settles").toBe(true);
});
