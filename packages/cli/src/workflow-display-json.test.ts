import { failureField } from "./model-provider-failure.js";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { stringifyWorkflowDisplayJson } from "./workflow-display-json.js";

function sourceFunctions(file: string, names: readonly string[]): string {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const functions = parsed.statements.filter((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ""));
  expect(functions.length === names.length, "WJS-SEAM").toBe(true);
  return ts.transpileModule(functions.map((node) => node.getText(parsed).replace(/^export\s+/, "")).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText;
}

function initJsonBranch(): string {
  const source = readFileSync(new URL("./init-command.ts", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("init-command.ts", source, ts.ScriptTarget.Latest, true);
  const owner = parsed.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "initCommand");
  const branches = owner?.body?.statements.filter((node): node is ts.IfStatement => ts.isIfStatement(node) && ts.isIdentifier(node.expression) && node.expression.text === "json") ?? [];
  expect(branches.length === 1, "WJS-INIT-BRANCH").toBe(true);
  return ts.transpileModule(branches[0]!.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}

function controlCodes(): number[] {
  return [
    ...Array.from({ length: 32 }, (_, index) => index),
    ...Array.from({ length: 33 }, (_, index) => 127 + index),
    0xad, 0x600, 0x61c, 0x6dd, 0x70f, 0x890, 0x8e2, 0x180e,
    ...Array.from({ length: 5 }, (_, index) => 0x200b + index),
    ...Array.from({ length: 7 }, (_, index) => 0x2028 + index),
    ...Array.from({ length: 5 }, (_, index) => 0x2060 + index),
    ...Array.from({ length: 10 }, (_, index) => 0x2066 + index),
    0xfeff, 0xfff9, 0xfffa, 0xfffb, 0x110bd, 0x110cd, 0x13430, 0xe0001, 0xe0041, 0xe007f
  ];
}

function controlValue(): string {
  return "left" + controlCodes().map((code) => String.fromCodePoint(code)).join("") + "right";
}

function unsafeCount(text: string): number {
  // Newlines used for JSON layout are not string data. All other raw controls are forbidden.
  return text.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0;
}

function assertJsonDisplay(text: string, expected: unknown): void {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("WJS-INVALID-JSON"); }
  expect(JSON.stringify(parsed) === JSON.stringify(expected), "WJS-ROUND-TRIP").toBe(true);
  expect(unsafeCount(text) === 0, "WJS-NO-RAW-CONTROLS").toBe(true);
  const decodedBytes = Buffer.from(text, "utf8").toString("utf8");
  expect(unsafeCount(decodedBytes) === 0, "WJS-OUTPUT-BYTES").toBe(true);
}

function capture(bindings: Record<string, unknown> = {}) {
  let text = "";
  const write = (value: string) => { text += value; };
  const context = createContext({
    stringifyWorkflowDisplayJson, writeWorkflowOutput, workflowOutputWriter: (_channel: string, writer?: { write(value: string): void }) => workflowOutputWriter("stdout", writer ?? { write }),
    process: { stdout: { write } }, io: { stdout: { write } },
    maskEchoedValue: (value: string) => value, workflowApprovalJsonField: (value: string) => value,
    ...bindings
  });
  return { context, text: () => text };
}

describe("WJS", () => {
  it("WJS-001", () => {
    const value = controlValue();
    const slash = String.fromCodePoint(92);
    const fixture = {
      id: value, nested: { [value]: value },
      literalEscapes: ["n", "t", "b", "f", "r", "u202e", "udb40", "u0000"].map((suffix) => slash + suffix),
      punctuation: slash + String.fromCodePoint(34) + "/",
      ordinary: String.fromCodePoint(0x10400), loneSurrogate: String.fromCharCode(0xd800)
    };
    const before = JSON.stringify(fixture);
    const text = stringifyWorkflowDisplayJson(fixture);
    assertJsonDisplay(text, fixture);
    for (const code of controlCodes()) {
      const escaped = String.fromCodePoint(code).split("").map((unit) => slash + "u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join("");
      expect(text.includes(escaped), "WJS-UNICODE-ESCAPE").toBe(true);
    }
    // Positive control: the pre-fix serializer leaves format/separator needles in output; count only.
    expect(unsafeCount(before) > 0, "WJS-UNSAFE-POSITIVE").toBe(true);
    expect(before === JSON.stringify(fixture), "WJS-NON-MUTATION").toBe(true);
  });

  it("WJS-002", () => {
    const value = controlValue();
    const approval = { runId: value, approvalId: value, workflowId: value, nodeId: value, checkpointId: value, reason: value };
    const claim = { owner: value, id: value };
    const input = { path: value, approvals: [approval], claims: new Map([[value, claim]]), json: true };
    const before = JSON.stringify({ approval, claim });
    const shown = capture({ input });
    runInContext(sourceFunctions("./workflow-run-store-command.ts", ["printWorkflowApprovalQueue", "writeJson"]) + "\nprintWorkflowApprovalQueue(input);", shown.context);
    assertJsonDisplay(shown.text(), { path: value, approvals: [{ ...approval, claim }] });
    expect(before === JSON.stringify({ approval, claim }) && input.claims.get(value) === claim, "WJS-NON-MUTATION").toBe(true);
  });

  it("WJS-003", () => {
    const value = controlValue();
    const result = {
      id: value, workflowId: value, traceId: value, status: "waiting", supersteps: 1,
      output: { approvalId: value, [value]: value },
      steps: [{ nodeId: value, kind: "approval", status: "waiting", superstep: 1, runtimeRunId: value, runtimeTraceId: value, toolResult: { name: value }, error: value }],
      checkpoints: [{ id: value, phase: "waiting", superstep: 1, completedNodeIds: [value], scheduledNodeIds: [value], matchedEdgeIds: [value], nextNodeIds: [value], state: { waiting: { approvalId: value, nodeId: value } } }]
    };
    const input = { providerId: value, path: value, traceEvents: 1, traceOut: value, runStorePath: value, streamEvents: [{ id: value }], lineage: { id: value }, result, json: true };
    const before = JSON.stringify(input);
    const shown = capture({ input, failureField });
    runInContext(sourceFunctions("./cli-main.ts", ["printWorkflowRun", "summarizeWorkflowRun", "workflowValueToJson"]) + "\nprintWorkflowRun(input);", shown.context);
    const run = { ...result, steps: [{ nodeId: value, kind: "approval", status: "waiting", superstep: 1, runtimeRunId: value, runtimeTraceId: value, tool: value, error: value }] };
    assertJsonDisplay(shown.text(), { provider: value, workflow: value, traceEvents: 1, traceOut: value, runStore: value, streamEvents: input.streamEvents, lineage: input.lineage, run });
    expect(before === JSON.stringify(input), "WJS-NON-MUTATION").toBe(true);
  });

  it("WJS-004", () => {
    const value = controlValue();
    const workflow = { nodes: [{ id: value, kind: "approval", label: value, config: { approvalId: value, required: true } }] };
    const base = { action: "init", targetDir: value, agentId: value, commands: [value], files: [value] };
    const before = JSON.stringify({ workflow, base });
    const shown = capture({ workflow, base, json: true });
    runInContext(sourceFunctions("./init-command.ts", ["initWorkflowApproval", "initWorkflowApprovalField", "writeOut"]) + "\nconst result = { ...base, ...initWorkflowApprovalField(workflow) };\n" + initJsonBranch(), shown.context);
    assertJsonDisplay(shown.text(), { ...base, workflowApproval: { nodeId: value, approvalId: value, label: value, required: true } });
    expect(before === JSON.stringify({ workflow, base }), "WJS-NON-MUTATION").toBe(true);
  });

  it("WJS-005", () => {
    const fixture = { id: "run-one", approvalId: "ship", path: "runs.json", count: 1, enabled: true, empty: null };
    const text = stringifyWorkflowDisplayJson(fixture);
    expect(text === JSON.stringify(fixture, null, 2), "WJS-ORDINARY-BYTES").toBe(true);
    assertJsonDisplay(text, fixture);
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { vi } from "vitest";
// These are serializer-only cases; WDB tests exercise the real runMain masking boundary.
vi.mock("./environment-variable-name.js", () => ({ maskJsonDocumentText: (text: string) => text, maskEchoedValue: (text: string) => text }));

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowOutputWriter } from "./workflow-output.js";
