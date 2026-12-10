import { describe, expect, it, vi } from "vitest";
import { createSocietyDeadlineError, isSocietyDeadlineError } from "./society-deadline-error.js";
import { assertSpecialistAdmissionActive, awaitSpecialistAdmission } from "./specialist-admission-cancellation.js";

const caught = (fn: () => void): Error => { try { fn(); } catch (e) { return e as Error; } throw new Error("did not throw"); };

describe("assertSpecialistAdmissionActive", () => {
  it("returns for no signal and for a live signal", () => {
    expect(() => assertSpecialistAdmissionActive(undefined)).not.toThrow();
    expect(() => assertSpecialistAdmissionActive(new AbortController().signal)).not.toThrow();
  });
  it("throws an AbortError carrying the reason message, or a default one", () => {
    const c = new AbortController();
    c.abort(new Error("operator stopped"));
    const e = caught(() => assertSpecialistAdmissionActive(c.signal));
    expect(e.name).toBe("AbortError");
    expect(e.message).toBe("operator stopped");
    const d = new AbortController();
    d.abort("plain string");
    expect(caught(() => assertSpecialistAdmissionActive(d.signal)).message).toBe("Specialist admission aborted.");
  });
  it("keeps a society deadline identity across the boundary", () => {
    const c = new AbortController();
    c.abort(createSocietyDeadlineError(900));
    expect(isSocietyDeadlineError(caught(() => assertSpecialistAdmissionActive(c.signal)))).toBe(true);
  });
  it("does not invent a deadline identity for a caller abort that mentions one", () => {
    const c = new AbortController();
    c.abort(new Error("maxWallClockMs:900"));
    expect(isSocietyDeadlineError(caught(() => assertSpecialistAdmissionActive(c.signal)))).toBe(false);
  });
});

describe("awaitSpecialistAdmission", () => {
  it("runs the work without a signal", async () => {
    await expect(awaitSpecialistAdmission(undefined, async () => 7)).resolves.toBe(7);
  });
  it("does not start the work when already aborted", async () => {
    const c = new AbortController();
    c.abort();
    const work = vi.fn(async () => 1);
    await expect(awaitSpecialistAdmission(c.signal, work)).rejects.toMatchObject({ name: "AbortError" });
    expect(work).not.toHaveBeenCalled();
  });
  it("rejects when aborted during the work, and removes its listener on every path", async () => {
    const c = new AbortController();
    const add = vi.spyOn(c.signal, "addEventListener");
    const remove = vi.spyOn(c.signal, "removeEventListener");
    const p = awaitSpecialistAdmission(c.signal, () => new Promise<number>(() => undefined));
    c.abort(new Error("mid-flight"));
    await expect(p).rejects.toMatchObject({ name: "AbortError", message: "mid-flight" });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0][1]).toBe(add.mock.calls[0][1]);
    const ok = new AbortController();
    const rm2 = vi.spyOn(ok.signal, "removeEventListener");
    await expect(awaitSpecialistAdmission(ok.signal, async () => "done")).resolves.toBe("done");
    expect(rm2).toHaveBeenCalledTimes(1);
    const rm3 = vi.spyOn(new AbortController().signal, "removeEventListener");
    void rm3;
  });
  it("propagates the work's own rejection and still removes the listener", async () => {
    const c = new AbortController();
    const rm = vi.spyOn(c.signal, "removeEventListener");
    await expect(awaitSpecialistAdmission(c.signal, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(rm).toHaveBeenCalledTimes(1);
  });
  it("a deadline abort during the work keeps its deadline identity (outer run must report a timeout, not a cancel)", async () => {
    const c = new AbortController();
    const p = awaitSpecialistAdmission(c.signal, () => new Promise<number>(() => undefined));
    c.abort(createSocietyDeadlineError(10));
    const e = await p.catch((x: unknown) => x);
    expect(isSocietyDeadlineError(e)).toBe(true);
  });
});
