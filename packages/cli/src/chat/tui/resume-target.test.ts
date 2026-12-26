import { describe, expect, it } from "vitest";
import { resolveResumeTarget } from "./resume-target.js";

const SESSIONS = [
  { id: "s-newest", turns: 2, createdAt: "2026-10-24T10:02:00Z", current: true },
  { id: "s-middle", turns: 1, createdAt: "2026-10-24T10:01:00Z" },
  { id: "s-oldest", turns: 3, createdAt: "2026-10-24T10:00:00Z" }
];

describe("resolveResumeTarget", () => {
  it("numbers sessions 1-based in the picker's order: most recently active first, the current one last (TUI-B04 X31)", () => {
    expect(resolveResumeTarget(SESSIONS, "1")).toEqual({ ok: true, id: "s-middle", current: false });
    expect(resolveResumeTarget(SESSIONS, "2")).toEqual({ ok: true, id: "s-oldest", current: false });
    expect(resolveResumeTarget(SESSIONS, "3")).toEqual({ ok: true, id: "s-newest", current: true });
  });

  it("an empty launch gets no number, as in the picker, but its exact id still resolves", () => {
    const withEmpty = [{ id: "s-empty", turns: 0, createdAt: "2026-10-24T10:03:00Z" }, ...SESSIONS];
    expect(resolveResumeTarget(withEmpty, "1")).toEqual({ ok: true, id: "s-middle", current: false });
    const outOfRange = resolveResumeTarget(withEmpty, "4");
    expect(outOfRange.ok ? "" : outOfRange.message).toBe("no session #4 — there are 3 saved sessions (most recent first). /sessions opens the list.");
    expect(resolveResumeTarget(withEmpty, "s-empty")).toEqual({ ok: true, id: "s-empty", current: false });
  });

  it("accepts an exact session id", () => {
    expect(resolveResumeTarget(SESSIONS, "s-oldest")).toEqual({ ok: true, id: "s-oldest", current: false });
  });

  it("takes a name with blanks, and in quotation marks one of digits", () => {
    const named = [...SESSIONS, { id: "one two", turns: 1, createdAt: "2026-10-24T09:59:00Z" }, { id: "2", turns: 1, createdAt: "2026-10-24T09:58:00Z" }];
    expect(resolveResumeTarget(named, "one two")).toEqual({ ok: true, id: "one two", current: false });
    expect(resolveResumeTarget(named, '"one two"')).toEqual({ ok: true, id: "one two", current: false });
    expect(resolveResumeTarget(named, '"2"')).toEqual({ ok: true, id: "2", current: false });
    expect(resolveResumeTarget(named, "2")).toEqual({ ok: true, id: "s-oldest", current: false });
    const unknown = resolveResumeTarget(named, "one three");
    expect(unknown.ok ? "" : unknown.message).toContain('no saved session "one three"');
  });

  it("an out-of-range number or unknown id is a one-line reason, never a guess", () => {
    const outOfRange = resolveResumeTarget(SESSIONS, "7");
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.ok ? "" : outOfRange.message).toContain("no session #7 — there are 3 saved sessions");
    expect(resolveResumeTarget(SESSIONS, "0").ok).toBe(false);
    const unknown = resolveResumeTarget(SESSIONS, "s-gone");
    expect(unknown.ok ? "" : unknown.message).toContain('no saved session "s-gone"');
    expect(resolveResumeTarget([], "1").ok ? "" : (resolveResumeTarget([], "1") as { message: string }).message).toContain("no saved sessions");
  });
});
