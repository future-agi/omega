import { describe, expect, it } from "vitest";
import { completeSlash } from "./complete.js";

const CMDS = ["/review", "/review-comments", "/resume", "/run", "/help", "/model"];

describe("completeSlash", () => {
  it("completes a unique prefix to the full command + space", () => {
    expect(completeSlash("/mo", CMDS)).toEqual({ value: "/model ", candidates: [] });
  });
  it("completes to the longest common prefix and returns candidates when ambiguous", () => {
    const r = completeSlash("/re", CMDS);
    expect(r.value).toBe("/re"); // lcp of review/review-comments/resume/run is "/r"; but "/re" matches review*/resume → lcp "/re"
    expect(r.candidates).toEqual(["/review", "/review-comments", "/resume"]);
  });
  it("advances to a deeper common prefix", () => {
    const r = completeSlash("/rev", CMDS);
    expect(r.value).toBe("/review"); // lcp of /review,/review-comments
    expect(r.candidates).toEqual(["/review", "/review-comments"]);
  });
  it("leaves non-slash or spaced input untouched", () => {
    expect(completeSlash("hello", CMDS)).toEqual({ value: "hello", candidates: [] });
    expect(completeSlash("/review x", CMDS)).toEqual({ value: "/review x", candidates: [] });
  });
  it("no match leaves input untouched", () => {
    expect(completeSlash("/zzz", CMDS)).toEqual({ value: "/zzz", candidates: [] });
  });
});
