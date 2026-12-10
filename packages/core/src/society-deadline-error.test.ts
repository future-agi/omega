import { describe, expect, it } from "vitest";
import { createSocietyDeadlineError, inheritSocietyDeadlineIdentity, isSocietyDeadlineError } from "./society-deadline-error.js";

describe("society deadline identity", () => {
  it("a created deadline error is recognised and names the wall-clock budget", () => {
    const e = createSocietyDeadlineError(1500);
    expect(isSocietyDeadlineError(e)).toBe(true);
    expect(e.message).toBe("maxWallClockMs:1500");
  });

  it("a caller Error or string whose message mentions the deadline is NOT a deadline error", () => {
    expect(isSocietyDeadlineError(new Error("maxWallClockMs:1500"))).toBe(false);
    expect(isSocietyDeadlineError("maxWallClockMs:1500")).toBe(false);
    expect(isSocietyDeadlineError(Object.assign(new Error("x"), { name: "SocietyDeadline" }))).toBe(false);
    expect(isSocietyDeadlineError(undefined)).toBe(false);
    expect(isSocietyDeadlineError(null)).toBe(false);
  });

  it("two deadline errors are independent identities", () => {
    const a = createSocietyDeadlineError(1);
    const b = new Error("copy");
    expect(isSocietyDeadlineError(b)).toBe(false);
    inheritSocietyDeadlineIdentity(a, b);
    expect(isSocietyDeadlineError(b)).toBe(true);
  });

  it("inherit copies identity only from a real deadline error and keeps the target name", () => {
    const wrapper = Object.assign(new Error("wrapped"), { name: "AbortError" });
    inheritSocietyDeadlineIdentity(new Error("maxWallClockMs:5"), wrapper);
    expect(isSocietyDeadlineError(wrapper)).toBe(false);
    inheritSocietyDeadlineIdentity("nope", wrapper);
    expect(isSocietyDeadlineError(wrapper)).toBe(false);
    inheritSocietyDeadlineIdentity(createSocietyDeadlineError(5), wrapper);
    expect(isSocietyDeadlineError(wrapper)).toBe(true);
    expect(wrapper.name).toBe("AbortError");
  });
});
