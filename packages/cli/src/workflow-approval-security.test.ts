import { blockedNodeText } from "./agent-model-providers.js";
import { failureField, plainModelFailure } from "./model-provider-failure.js";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Unit isolation: no saved account or environment values are read by these display tests.
vi.mock("./environment-variable-name.js", () => ({ maskEchoedValue: (value: string) => value, maskJsonDocumentText: (text: string) => text }));
import * as approvalDisplay from "./workflow-approval-display.js";

function sourceFunctions(file: string, names: readonly string[]): string {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const functions = parsed.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ""));
  expect(functions.length === names.length, "WAS-SEAM").toBe(true);
  const text = functions.map((node) => node.getText(parsed).replace(/^export\s+/, "")).join("\n");
  return ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}

function display(input: { approvalId?: string; nodeId?: string; label?: string; runId?: string; store?: string } = {}) {
  const approvalId = input.approvalId ?? "ship";
  const nodeId = input.nodeId ?? "gate";
  const runId = input.runId ?? "run-one";
  const store = input.store ?? ".omega/workflow-runs.json";
  const result = {
    id: runId, traceId: "trace-one", status: "waiting", supersteps: 1, steps: [], output: { waiting: { nodeId, approvalId } },
    checkpoints: [{ phase: "waiting", superstep: 1, nextNodeIds: [nodeId], state: { steps: [{ nodeId, status: "waiting", superstep: 1, waiting: { kind: "approval", nodeId, approvalId } }] } }]
  };
  const workflow = { nodes: [{ id: nodeId, kind: "approval", label: input.label ?? "Release sign-off", config: { approvalId } }] };
  const before = JSON.stringify({ result, workflow });
  let text = "";
  const context = createContext({
    ...approvalDisplay, writeWorkflowOutput, workflowOutputWriter: () => workflowOutputWriter("stdout", { write: (value: string) => { text += value; } }),
    maskEchoedValue: (value: string) => value,
    DEFAULT_WORKFLOW_RUN_STORE_PATH: ".omega/workflow-runs.json",
    summarizeWorkflowRun: () => ({}),
    renderWorkflowValue: (value: unknown) => JSON.stringify(value),
    process: { stdout: { write: (value: string) => { text += value; } } },
    writeOut: (_io: unknown, value: string) => { writeWorkflowOutput(workflowOutputWriter("stdout", { write: (chunk) => { text += chunk; } }), { text: value.replace(/\n$/u, "") }); },
    result, workflow, store
  });
  runInContext(sourceFunctions("./cli-main.ts", ["workflowApprovalWaitLine", "printWorkflowRun"]), context);
  runInContext(sourceFunctions("./init-command.ts", ["initWorkflowApproval", "writeInitWorkflowApprovalLine"]), context);
  return {
    wait: () => { text = ""; runInContext('printWorkflowRun({ providerId: "echo", path: "workflow.json", result, traceEvents: 0, runStorePath: store, json: false })', context); return text; },
    init: () => { text = ""; runInContext("writeInitWorkflowApprovalLine({}, workflow)", context); return text; },
    unchanged: () => before === JSON.stringify({ result, workflow })
  };
}

const warning = "this request contains hidden control characters";
const instruction = "Use 'omega workflow approvals --json' to obtain the exact ids; for a non-default store, supply its original --run-store path.";
function guarded(text: string): void {
  expect(text.split("\n").includes(warning), "WAS-WARNING").toBe(true);
  expect(text.includes(instruction), "WAS-INSTRUCTION").toBe(true);
  expect(!text.includes("omega workflow approve "), "WAS-NO-COMMAND").toBe(true);
  expect(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/u.test(text), "WAS-NO-CONTROLS").toBe(true);
}

describe("WAS", () => {
  it("WAS-001", () => {
    const needle = String.fromCodePoint(0x202e);
    const shown = display({ nodeId: "gate" + needle + "one" });
    guarded(shown.wait());
    expect(shown.unchanged(), "WAS-ORIGINAL-BYTES").toBe(true);
  });

  it("WAS-002", () => {
    const needle = String.fromCodePoint(0x202e);
    const shown = display({ label: "Review " + needle + "one" });
    guarded(shown.init());
    expect(shown.unchanged(), "WAS-ORIGINAL-BYTES").toBe(true);
  });

  it("WAS-003", () => {
    const esc = String.fromCodePoint(27);
    const sequences = [esc + "[31m", esc + "]0;changed" + String.fromCodePoint(7), String.fromCodePoint(0x9b) + "2J"];
    for (const sequence of sequences) {
      for (const field of ["approvalId", "nodeId", "runId", "store"] as const) {
        const shown = display({ [field]: "left" + sequence + "right" });
        guarded(shown.wait());
        expect(shown.unchanged(), "WAS-ORIGINAL-BYTES").toBe(true);
      }
      guarded(display({ label: "left" + sequence + "right" }).init());
    }
  });

  it("WAS-004", () => {
    for (const code of [0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff, 0xad, 0x61c, 0x2066]) {
      const value = "left" + String.fromCodePoint(code) + "right";
      guarded(display({ approvalId: value }).wait());
      guarded(display({ label: value }).init());
    }
  });

  it("WAS-005", () => {
    const shown = display();
    const wait = shown.wait().split("\n").find((line) => line.startsWith("Waiting for approval"));
    expect(wait === "Waiting for approval ship at node gate. Approve: omega workflow approve run-one --approval ship   Reject: add --reject --reason \"<why>\"", "WAS-ASCII-WAIT").toBe(true);
    expect(shown.init() === "Workflow: every run waits at Release sign-off (approval ship) until it is approved: omega workflow approve <runId> --approval ship\n", "WAS-ASCII-INIT").toBe(true);
    expect(approvalDisplay.workflowApprovalCommand("run-one", "ship", "runs.json") === "omega workflow approve run-one --approval ship --run-store runs.json", "WAS-ASCII-COMMAND").toBe(true);
    expect(shown.unchanged(), "WAS-ORIGINAL-BYTES").toBe(true);
  });

  it("WAS-006", () => {
    for (const code of [10, 9]) guarded(display({ nodeId: "left" + String.fromCodePoint(code) + "right" }).wait());
    const value = "left" + String.fromCodePoint(0x202e) + "right";
    expect(approvalDisplay.workflowApprovalCommand("run-one", value) === instruction, "WAS-DIRECT-COMMAND").toBe(true);
  });
});

// Execute the actual approve/resume printer calls, including their composite paths, rather than a copied expression.
function workflowCallerPrint(name: "workflowApprove" | "workflowResume"): string {
  const source = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("cli-main.ts", source, ts.ScriptTarget.Latest, true);
  const owner = parsed.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  expect(owner !== undefined, "WAS-CALLER-SEAM").toBe(true);
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "printWorkflowRun") calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(owner!);
  expect(calls.length === 1, "WAS-CALLER-COUNT").toBe(true);
  return ts.transpileModule(calls[0]!.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}

function fullWorkflowDisplay(overrides: Record<string, unknown> = {}, approvalId = "ship") {
  const nodeId = "gate";
  const result = {
    id: "run-one", traceId: "trace-one", status: "waiting", supersteps: 1, steps: [], output: { waiting: { nodeId, approvalId } },
    checkpoints: [{ phase: "waiting", superstep: 1, nextNodeIds: [nodeId], state: { steps: [{ nodeId, status: "waiting", superstep: 1, waiting: { kind: "approval", nodeId, approvalId } }] } }]
  };
  const input = { providerId: "echo", path: "workflow.json", result, traceEvents: 0, runStorePath: ".omega/workflow-runs.json", traceOut: undefined, lineage: undefined, json: false, ...overrides };
  const before = JSON.stringify(input);
  let text = "";
  const context = createContext({
    ...approvalDisplay, writeWorkflowOutput, workflowOutputWriter: () => workflowOutputWriter("stdout", { write: (value: string) => { text += value; } }),
    DEFAULT_WORKFLOW_RUN_STORE_PATH: ".omega/workflow-runs.json",
    blockedNodeText, failureField, plainModelFailure,
    summarizeWorkflowRun: () => ({}),
    summarizeWorkflowRunLineage: () => input.lineage,
    process: { stdout: { write: (value: string) => { text += value; } } },
    input, provider: { id: input.providerId }, runStorePath: input.runStorePath,
    record: input.result, approval: { approvalId }, continued: { run: input.result },
    trace: { events: [] }, traceOut: input.traceOut, args: [], hasFlag: () => input.json
  });
  runInContext(sourceFunctions("./cli-main.ts", ["workflowApprovalWaitLine", "printWorkflowRun", "renderWorkflowValue"]), context);
  return {
    print: (caller?: "workflowApprove" | "workflowResume") => { text = ""; runInContext(caller === undefined ? "printWorkflowRun(input)" : workflowCallerPrint(caller), context); return text; },
    unchanged: () => before === JSON.stringify(input)
  };
}

function assertSafeWorkflowRows(text: string): void {
  expect(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/u.test(text), "WAS-ROWS-SAFE").toBe(true);
}

describe("WAS-R2", () => {
  it("WAS-007", () => {
    const esc = String.fromCodePoint(27);
    const needles = [esc + "[31m", esc + "]0;changed" + String.fromCodePoint(7), String.fromCodePoint(0x9b) + "2J", ...[9, 10, 13, 0x202e, 0x2028, 0x2029, 0x180e, 0x206a, 0xe0001].map((code) => String.fromCodePoint(code))];
    for (const needle of needles) {
      const store = "runs" + needle + "/queue.json";
      const approvalId = "ship" + needle + "one";
      const shown = fullWorkflowDisplay({ runStorePath: store }, approvalId);
      for (const caller of ["workflowApprove", "workflowResume"] as const) {
        const text = shown.print(caller);
        guarded(text);
        assertSafeWorkflowRows(text);
        const composite = store + ":run-one" + (caller === "workflowApprove" ? ":" + approvalId : "");
        expect(text.split("\n")[0] === "Workflow: " + approvalDisplay.workflowApprovalDisplayText(composite), "WAS-COMPOSITE-ROW").toBe(true);
        expect(!text.includes(composite), "WAS-COMPOSITE-NOT-RAW").toBe(true);
        expect(shown.unchanged(), "WAS-ORIGINAL-BYTES").toBe(true);
      }
    }
  });

  it("WAS-008", () => {
    const value = "left" + String.fromCodePoint(27) + "[31m" + String.fromCodePoint(13, 10, 9, 0x202e, 0x180e, 0xe0041) + "right";
    for (const status of ["waiting", "succeeded", "failed"]) {
      const result = { id: value, traceId: value, status, supersteps: 1, steps: [{ status: "failed", nodeId: value, error: value }], checkpoints: [], output: value };
      const shown = fullWorkflowDisplay({ path: value, providerId: value, traceOut: value, runStorePath: value, lineage: { continuationCount: value }, result });
      const text = shown.print();
      assertSafeWorkflowRows(text);
      const safe = approvalDisplay.workflowApprovalDisplayText(value);
      for (const label of ["Workflow", "Provider", "Run", "Trace", "Trace output", "Run store", "Continuations", "Output"]) {
        expect(text.split("\n").includes(label + ": " + safe), "WAS-TEXT-FIELD").toBe(true);
      }
      expect(text.split("\n").includes("Failed node: " + safe + " " + safe), "WAS-FAILED-FIELDS").toBe(true);
      expect(text.split("\n").includes("Status: " + status), "WAS-STATUS-FIELD").toBe(true);
      expect(shown.unchanged(), "WAS-ORIGINAL-BYTES").toBe(true);
    }
  });
});

describe("WAS-R3", () => {
  it("WAS-009", () => {
    for (const code of [0xd800, 0xdbff, 0xdc00, 0xdfff]) {
      const value = "left" + String.fromCharCode(code) + "right";
      for (const field of ["approvalId", "nodeId", "runId", "store"] as const) guarded(display({ [field]: value }).wait());
      guarded(display({ label: value }).init());
      const shown = approvalDisplay.workflowApprovalDisplayText(value);
      const escape = String.fromCharCode(92) + "u" + code.toString(16).toUpperCase();
      expect(shown.includes(escape) && !shown.includes(String.fromCharCode(0xfffd)), "WAS-SURROGATE-VISIBLE").toBe(true);
      expect(approvalDisplay.workflowApprovalJsonField(value) === value, "WAS-SURROGATE-JSON-FIELD").toBe(true);
    }
  });

  it("WAS-010", () => {
    const value = "left" + String.fromCodePoint(0x1f680) + "right";
    expect(approvalDisplay.workflowApprovalDisplayText(value) === value && !approvalDisplay.workflowApprovalHasHiddenCharacters([value]), "WAS-VALID-PAIR-UNCHANGED").toBe(true);
    expect(approvalDisplay.workflowApprovalCommand("run-one", value).includes(value), "WAS-VALID-PAIR-COMMAND").toBe(true);
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowOutputWriter } from "./workflow-output.js";
