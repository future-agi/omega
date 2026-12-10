import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { workflowRunDisplayStatus } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { workflowApprovalDisplayText } from "./workflow-approval-display.js";
import { stringifyWorkflowDisplayJson } from "./workflow-display-json.js";
import { workflowRunClaimHint } from "./workflow-resume-claim.js";

// Printer-only tests isolate known values. WDB uses real process output masking.
vi.mock("./environment-variable-name.js", () => ({ maskEchoedValue: (value: string) => value, maskJsonDocumentText: (value: string) => value }));
function functions(file: string, names: readonly string[]): string {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const selected = parsed.statements.filter((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ""));
  expect(selected.length === names.length, "WDP-SOURCE-SEAM").toBe(true);
  return ts.transpileModule(selected.map((node) => node.getText(parsed).replace(/^export\s+/, "")).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}
function sentinel(): string { return "left" + [27, 91, 51, 49, 109, 10, 9, 0x202e, 0x180e, 0xe0001, 0x2028].map((code) => String.fromCodePoint(code)).join("") + "right"; }
function unsafeCount(text: string): number { return text.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0; }
function capture(bindings: Record<string, unknown>) {
  let text = "";
  const context = createContext({ writeWorkflowOutput, workflowCount, workflowOutputWriter: () => workflowOutputWriter("stdout", { write: (value: string) => { text += value; } }), workflowApprovalDisplayText, stringifyWorkflowDisplayJson, workflowRunClaimHint, process: { stdout: { write: (value: string) => { text += value; } } }, ...bindings });
  return { context, text: () => Buffer.from(text).toString("utf8"), clear: () => { text = ""; } };
}
function inert(text: string, value: string): void {
  expect(unsafeCount(text) === 0 && !text.includes(value), "WDP-INERT-DATA").toBe(true);
  expect(text.includes("left") && text.includes("right") && text.includes("\n"), "WDP-FIELDS-AND-LAYOUT").toBe(true);
  expect(unsafeCount(value) > 0, "WDP-PREDECESSOR-NEEDLE-COUNT").toBe(true);
}

describe("WDP", () => {
  it("WDP-001", () => {
    const value = sentinel();
    const record = { id: value, workflowId: value, traceId: value, status: value, streamEvents: [], run: { steps: [{ nodeId: value, status: "failed", error: value }], checkpoints: [], output: value } };
    const approval = { runId: value, approvalId: value, workflowId: value, nodeId: value, checkpointId: value, reason: value };
    const evidence = { streamEvents: [], agentRuns: 1, steps: [{ nodeId: value, status: value, superstep: 1, error: value, input: value, output: value, childRuns: [{ workflowId: value, runId: value, status: value, index: 0, agentRuns: 1 }] }, { nodeId: value, status: "waiting", superstep: 1, input: value, waiting: { reason: value } }] };
    const input = { path: value, record, records: [record], approvals: [approval], claims: new Map([[value, { claimId: value, source: value, claimedAt: value }]]), json: false };
    const before = JSON.stringify({ input, evidence, claims: [...input.claims] });
    const shown = capture({ input, workflowRunEvidence: () => evidence, workflowRunDisplayStatus });
    const names = ["printWorkflowRunList", "printWorkflowApprovalQueue", "printWorkflowRunRecord", "printWorkflowEvidence"];
    runInContext(functions("workflow-run-store-command.ts", [...names, "renderWorkflowValue"]), shown.context);
    for (const name of names) { shown.clear(); runInContext(name + "(input);", shown.context); inert(shown.text(), value); }
    expect(before === JSON.stringify({ input, evidence, claims: [...input.claims] }), "WDP-NON-MUTATION").toBe(true);
  });

  it("WDP-002", () => {
    const value = sentinel(), event = { kind: value, nodeId: value, superstep: 1, attempt: 1, currentNodeIds: [value], nextNodeIds: [value], error: value };
    const before = JSON.stringify(event);
    const shown = capture({ event, stringArray: (value: unknown) => Array.isArray(value) ? value.filter((item) => typeof item === "string") : [] });
    runInContext(functions("cli-main.ts", ["printWorkflowStreamEvent", "printWorkflowStreamJsonEvent", "formatWorkflowStreamLine"]), shown.context);
    for (const name of ["printWorkflowStreamEvent", "printWorkflowStreamJsonEvent"]) {
      shown.clear(); runInContext(name + "(event);", shown.context); inert(shown.text(), value);
      expect(shown.text().split("\n").length === 2, "WDP-STREAM-ONE-ROW").toBe(true);
    }
    expect(before === JSON.stringify(event), "WDP-STREAM-NON-MUTATION").toBe(true);
  });

  it("WDP-003", () => {
    const value = sentinel(), input = { path: value, issues: [{ severity: "error", path: value, message: value }], json: false };
    const before = JSON.stringify(input.issues);
    const shown = capture({ input });
    runInContext(functions("cli-main.ts", ["printWorkflowValidation", "writeWorkflowDisplayJson"]), shown.context);
    runInContext("printWorkflowValidation(input);", shown.context); inert(shown.text(), value);
    input.json = true; shown.clear(); runInContext("printWorkflowValidation(input);", shown.context);
    let receipt: any; try { receipt = JSON.parse(shown.text()); } catch { throw new Error("WDP-VALIDATION-JSON"); }
    expect(receipt.path === value && receipt.issues[0].message === value && receipt.ok === false && unsafeCount(shown.text()) === 0, "WDP-VALIDATION-LOSSLESS").toBe(true);
    expect(before === JSON.stringify(input.issues), "WDP-VALIDATION-NON-MUTATION").toBe(true);
  });

  it("WDP-004", () => {
    const value = sentinel();
    const result = { id: value, passed: false, passedCases: 0, score: 0, caseResults: [{ id: value, passed: false, score: 0, workflowRunId: value, judgeResults: [{ id: value, passed: false, required: true }] }] };
    const record = { id: value, policyId: value, version: 1, status: value, profileId: value, profile: {}, workflowId: value, adaptationId: value, workflowOptimizationResultId: value, evidenceCount: 1, recommendationCount: 1, fingerprint: value };
    const input = { result, record, records: [record], providerId: value, workflowPath: value, suitePath: value, traceEvents: 1, traceOut: value, evalStore: value, suiteRecord: { id: value, version: 1 }, runRecord: { id: value }, storePath: value, json: false };
    const before = JSON.stringify(input);
    const shown = capture({ input, summarizeWorkflowEvalSuiteResult: () => ({}), summarizeWorkflowCommunicationPolicyRecord: () => ({}) });
    const names = ["printWorkflowEvalResult", "printWorkflowCommunicationPolicyRecord", "printWorkflowCommunicationPolicyList"];
    runInContext(functions("cli-main.ts", names), shown.context);
    for (const name of names) { shown.clear(); runInContext(name + "(input);", shown.context); inert(shown.text(), value); }
    expect(before === JSON.stringify(input), "WDP-EVAL-POLICY-NON-MUTATION").toBe(true);
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowCount, workflowOutputWriter } from "./workflow-output.js";
