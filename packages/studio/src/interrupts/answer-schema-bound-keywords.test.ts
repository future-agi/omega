// A wait whose answerSchema holds a malformed bound keyword gets a 422 that names the keyword and its schema path, not a
// 500 from the validator reading the bound.
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { answerProblems, checkDecision } from "./decision.js";

const wait = (answerSchema: Record<string, unknown>) => ({ kind: "wait" as const, key: "ask", nodeId: "ask", label: null, tool: null, answerSchema });
const answer = (value: unknown) => ({ decision: "answer" as const, answer: value as never });
function status(run: () => void): number | undefined {
  try { run(); return undefined; } catch (error) { if (error instanceof StudioProtocolError) return error.status; throw error; }
}

describe("answering a wait whose answer schema has a malformed bound", () => {
  it("refuses an answer when required is not a list of strings (422, not 500)", () => {
    for (const required of [1, true, null, "name", { name: true }, [1]]) {
      const row = wait({ type: "object", required });
      expect(status(() => checkDecision(row, answer({ name: "x" }), undefined)), JSON.stringify(required)).toBe(422);
      expect(answerProblems(row.answerSchema as never, { name: "x" }), JSON.stringify(required)).toEqual([{
        path: "$", message: "cannot be checked: the wait node's answerSchema uses something Studio does not check (required has a value the validator cannot read at $.required)"
      }]);
    }
  });

  it("refuses an answer when a pattern does not compile (422, not 500)", () => {
    const row = wait({ type: "object", properties: { code: { type: "string", pattern: "(" } } });
    expect(status(() => checkDecision(row, answer({ code: "x" }), undefined))).toBe(422);
  });

  it("names the schema path of a malformed minimum the answer does not reach", () => {
    const schema = { type: "object", properties: { age: { type: "integer", minimum: "0" }, name: { type: "string" } } };
    expect(status(() => checkDecision(wait(schema), answer({ name: "x" }), undefined))).toBe(422);
    expect(answerProblems(schema, { name: "x" })).toEqual([{
      path: "$", message: "cannot be checked: the wait node's answerSchema uses something Studio does not check (minimum has a value the validator cannot read at $.properties.age.minimum)"
    }]);
  });

  it("accepts a matching answer when every bound is well formed", () => {
    const row = wait({ type: "object", required: ["age"], properties: { age: { type: "integer", minimum: 0, maximum: 130 }, name: { type: "string", maxLength: 3, pattern: "^[a-z]+$" } } });
    expect(status(() => checkDecision(row, answer({ age: 3, name: "ada" }), undefined))).toBeUndefined();
    expect(status(() => checkDecision(row, answer({ age: -1 }), undefined))).toBe(422);
  });
});
