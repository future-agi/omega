// After a person answers, the runtime's record of the answer reads as the answer: its kind, node id, resume key and
// resumed flag stay in Raw whatever the record's kind is called.

import { describe, expect, it } from "vitest";
import { answerShape, answerText } from "./answer-shape.js";

describe("an answered step's record", () => {
  it("shows the answer and none of the runtime's fields, for a kind other than wait or approval", () => {
    const shape = answerShape({ kind: "interrupt", nodeId: "n", resumeKey: "r", resumed: true, value: "yes" });
    const text = answerText(shape);
    expect(text).toContain("yes");
    for (const raw of ["kind", "nodeId", "resumeKey", "resumed", "interrupt"]) expect(text, raw).not.toContain(raw);
  });
  it("a resumed wait with its answer keeps reading as a sentence without the resumed flag", () => {
    const shape = answerShape({ kind: "wait", nodeId: "ask", resumeKey: "k", resumed: true, value: { plan: "Pro" } });
    expect(JSON.stringify(shape)).not.toMatch(/resumed|resumeKey|nodeId/);
  });
});
