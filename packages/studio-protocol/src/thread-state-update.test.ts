// parseStudioThreadStateUpdate: `values` may be left out only when `asNode` names the node and no `checkpointNs` is given.
import { describe, expect, it } from "vitest";
import { parseStudioThreadStateUpdate } from "./fork.js";

const status = (body: unknown): number | "parsed" => {
  try { parseStudioThreadStateUpdate(body); return "parsed"; } catch (error) { return (error as { status: number }).status; }
};

describe("thread state update body", () => {
  it("STUDIO-PROTOCOL-STATE-UPDATE-NO-VALUES-NEEDS-AS-NODE: asNode alone parses; every other body without values stays refused", () => {
    expect(status({ asNode: "x" })).toBe("parsed");
    expect(status({ asNode: "x", checkpointId: "c", reason: "r", acknowledgeDrift: true })).toBe("parsed");
    expect(status({})).toBe(400);
    expect(status({ checkpointId: "c" })).toBe(400);
    expect(status({ values: {} })).toBe(400);
    expect(status({ values: {}, asNode: "x" })).toBe(400);
    expect(status({ asNode: "x", checkpointNs: "a:b" })).toBe(400);
    expect(status({ asNode: "" })).toBe(400);
    expect(status({ asNode: "x", values: null })).toBe(400);
    expect(status({ values: { a: 1 } })).toBe("parsed");
  });
});
