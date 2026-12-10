// The page's one status (run-status) is said only once the page has read the run it follows, as the map draws it.
import { describe, expect, it } from "vitest";
import { pageStatusRunId } from "./page-status.js";

describe("pageStatusRunId", () => {
  it("is the route's run once the page has read it, and nothing before (the change stream alone never says it)", () => {
    expect(pageStatusRunId("r2", "r3", undefined)).toBeUndefined();
    expect(pageStatusRunId("r2", "r3", "r1")).toBeUndefined();
    expect(pageStatusRunId("r2", "r3", "r2")).toBe("r2");
  });

  it("is the last turn when the route names no run", () => {
    expect(pageStatusRunId(undefined, "r3", undefined)).toBe("r3");
    expect(pageStatusRunId(undefined, undefined, undefined)).toBeUndefined();
  });
});
