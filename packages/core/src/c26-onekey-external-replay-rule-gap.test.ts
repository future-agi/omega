import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The expanded census found this existing ungated continuation. FIX4f delegates the judge's
// retry to the public shared wrapper; retain this structural control against a local loop returning.
// Both RED and GREEN use this same assertion; only GREEN supplies the bench source repair.
const target = "packages/bench/src/memory-eval-codex-model.ts";
describe("one-key external continuation registration", () => {
  it("registers liveJudgeModel only when its retry is delegated or explicitly scoped and gated", () => {
    const filename = fileURLToPath(new URL("../../../" + target, import.meta.url));
    const sf = ts.createSourceFile(target, readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let owner: ts.FunctionDeclaration | undefined;
    function find(n: ts.Node): void {
      if (ts.isFunctionDeclaration(n) && n.name?.text === "liveJudgeModel") owner = n;
      ts.forEachChild(n, find);
    }
    find(sf);
    expect(owner, "RULE_GAP missing registered benchmark owner").toBeDefined();
    const calls: string[] = [];
    let retryLoops = 0;
    function inspect(n: ts.Node): void {
      if (ts.isCallExpression(n)) calls.push(n.expression.getText(sf));
      if (ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) retryLoops++;
      ts.forEachChild(n, inspect);
    }
    inspect(owner!);
    const delegated = retryLoops === 0 && calls.includes("createRetryingModelProvider");
    const scopedAndGated = calls.includes("createOneKeyGatewayReplayScope")
      && calls.includes("isOneKeyReplayForbidden") && calls.includes("gatewayReplay.failure");
    expect(delegated || scopedAndGated,
      "RULE_GAP FZ-FIX4D-EXTERNAL-001: liveJudgeModel catches any ModelProvider error and loops without the shared gate; ownership required").toBe(true);
  });
});
