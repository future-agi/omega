import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The replay-gate census only inspects catch clauses that call `retry`. Pin that both attempt loops keep
// their retry decision inside such a clause, so that guard can never pass vacuously.
const source = readFileSync(fileURLToPath(new URL("./model-retry.ts", import.meta.url)), "utf8");
const file = ts.createSourceFile("model-retry.ts", source, ts.ScriptTarget.Latest, true);

function callsIn(node: ts.Node): { name: string; start: number }[] {
  const found: { name: string; start: number }[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) found.push({ name: n.expression.getText(file), start: n.getStart(file) });
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function retryingCatchClauses(): { name: string; start: number }[][] {
  const clauses: { name: string; start: number }[][] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCatchClause(n)) {
      const calls = callsIn(n);
      if (calls.some((call) => call.name === "retry")) clauses.push(calls);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return clauses;
}

describe("retry decision shape", () => {
  it("keeps the generate and stream retry decisions inside catch clauses the census inspects", () => {
    const clauses = retryingCatchClauses();
    expect(clauses).toHaveLength(2);
    for (const calls of clauses) {
      const retry = calls.find((call) => call.name === "retry")!;
      expect(calls.some((call) => call.name === "gatewayReplay.failure" && call.start < retry.start)).toBe(true);
      expect(calls.some((call) => call.name === "replaySafe" && call.start < retry.start)).toBe(true);
    }
  });
});
