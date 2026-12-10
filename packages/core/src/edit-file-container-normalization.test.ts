// DRAFT, NOT RUN. Intended destination: packages/core/src/edit-file-container-normalization.test.ts.
// Scripted provider + in-memory sandbox only: no real model, network, shell, or filesystem calls.
// Gap: packages/core/src/baseline-bash-tools.ts:440-463
// and packages/core/src/tools.ts:528-549.
// Seam: packages/core/src/runtime.ts:3955-3984.
// Fixture precedent: packages/core/src/runtime-middleware.test.ts:159-205.
// Predicted RED on the pinned base: R1-R8 (alternate containers are rejected before approval/tool execution).
// Predicted passing controls on base and patch: C1-C6 (native forms, strict failures, isolation, raw registry).
// All outcomes below are predictions from source inspection, not execution receipts.
import { describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, Sandbox, ToolCall, ToolDefinition } from "./types.js";

const EDIT: JsonObject = { oldString: "alpha", newString: "ALPHA" };
const INPUT: JsonObject = { path: "fixture.txt", edits: [EDIT] };
const MARKER = "edit-file-container";
const BASE = "alpha\nbeta\n";

function builtInEdit(): ToolDefinition {
  return createBaselineBashTools({ allowNetwork: false, editApproval: { mode: "always" } })
    .find((tool) => tool.name === "edit_file")!;
}

interface FixtureOptions {
  readonly source?: string;
  readonly tool?: ToolDefinition;
  readonly denyApproval?: boolean;
  readonly denyAuthorization?: boolean;
  readonly argumentsError?: string;
  readonly middleware?: readonly RuntimeMiddleware[];
}

async function runCase(args: JsonObject, options: FixtureOptions = {}) {
  const tool = options.tool ?? builtInEdit();
  let contents = options.source ?? BASE;
  const reads: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const approvals: JsonObject[] = [];
  const authorized: JsonObject[] = [];
  const started: JsonObject[] = [];
  const bodyInputs: JsonObject[] = [];
  const sandbox: Sandbox = {
    mode: "local",
    async run() { throw new Error("Unexpected command execution in deterministic fixture"); },
    async listFiles() { throw new Error("Unexpected discovery in deterministic fixture"); },
    async readFile(path) { reads.push(path); return contents; },
    async writeFile(path, content) { writes.push({ path, content }); contents = content; }
  };
  const registry = new ToolRegistry({ validateInput: true }).register({
    ...tool,
    async execute(input, context) {
      const { callId: _callId, ...rest } = input;
      bodyInputs.push(rest);
      return tool.execute.call(tool, input, context);
    }
  });
  const call: ToolCall = {
    id: "edit-container-call",
    name: tool.name,
    arguments: args,
    ...(options.argumentsError === undefined ? {} : { argumentsError: options.argumentsError })
  };
  let providerRequests = 0;
  const provider: ModelProvider = {
    id: "edit-container-fixture",
    supports: ["text"],
    async generate() {
      providerRequests += 1;
      if (providerRequests === 1) return { content: "", toolCalls: [call] };
      if (providerRequests === 2) return { content: "Fixture complete." };
      throw new Error("Unexpected additional scripted request");
    }
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: registry,
    sandboxFactory: () => sandbox,
    trace,
    maxModelCalls: 2,
    ...(options.middleware === undefined ? {} : { middleware: options.middleware }),
    approveTool(request) {
      approvals.push(request.arguments);
      return { approved: options.denyApproval !== true, reason: "fixture approval decision" };
    },
    preActionAuthorizer: {
      authorize(request) {
        authorized.push(request.arguments);
        return { allowed: options.denyAuthorization !== true, reason: "fixture authorization decision" };
      }
    }
  });
  const agent: AgentSpec = {
    id: "edit-container-agent", name: "Edit container fixture", instructions: "Apply the scripted edit.",
    model: provider.id, tools: [tool.name], sandbox: { mode: "local", root: "." }
  };
  const output = await runtime.run(agent, { input: "Apply one edit.", sessionId: "edit-container-session" }, {
    onToolExecutionStarted: (startedCall) => { started.push(startedCall.arguments); }
  });
  expect(output.toolResults).toHaveLength(1);
  return {
    result: output.toolResults[0]!, output, events: await trace.list(output.traceId),
    reads, writes, approvals, authorized, started, bodyInputs, contents
  };
}

function expectSuccess(f: Awaited<ReturnType<typeof runCase>>, canonical: JsonObject, content: string) {
  expect(f.result).toMatchObject({ ok: true, content: { ok: true } });
  expect(f.approvals).toEqual([canonical]);
  expect(f.authorized).toEqual([canonical]);
  expect(f.started).toEqual([canonical]);
  expect(f.bodyInputs).toEqual([canonical]);
  expect(f.reads).toEqual([canonical["path"]]);
  expect(f.writes).toEqual([{ path: canonical["path"], content }]);
  expect(f.contents).toBe(content);
}

function expectPreflightFailure(f: Awaited<ReturnType<typeof runCase>>) {
  expect(f.result.ok).toBe(false);
  expect(f.result.error).toMatch(/Invalid input for/);
  expect(f.bodyInputs).toEqual([]);
  expect(f.approvals).toEqual([]);
  expect(f.authorized).toEqual([]);
  expect(f.started).toEqual([]);
  expect(f.reads).toEqual([]);
  expect(f.writes).toEqual([]);
  expect(f.contents).toBe(BASE);
}

const recoveredForms: Array<[string, JsonValue]> = [
  ["stringified array", JSON.stringify([EDIT])],
  ["single edit object", EDIT]
];

describe("built-in edit_file container recovery (draft)", () => {
  it.each(recoveredForms)("R1: %s becomes the same validated arguments and one write", async (_label, edits) => {
    const original = Object.freeze({ path: "fixture.txt", edits });
    const f = await runCase(original);
    expectSuccess(f, INPUT, "ALPHA\nbeta\n");
    expect(f.result.metadata?.["argumentsEditedBy"]).toEqual([MARKER]);
    expect(f.events.find((event) => event.kind === "tool.started")?.data["argumentsEditedBy"]).toEqual([MARKER]);
    expect(f.output.messages.find((message) => message.toolCalls?.length)?.toolCalls?.[0]?.arguments).toEqual(original);
    expect(original.edits).toBe(edits);
  });

  it("R2: a stringified two-hunk batch is validated and written once", async () => {
    const edits: JsonObject[] = [EDIT, { oldString: "beta", newString: "BETA" }];
    const f = await runCase({ path: "fixture.txt", edits: JSON.stringify(edits) });
    expectSuccess(f, { path: "fixture.txt", edits }, "ALPHA\nBETA\n");
    expect(f.result.content).toMatchObject({ edits: 2, replacements: 2 });
  });

  it.each(recoveredForms)("R3: %s does not guess or reinterpret replacement text", async (label) => {
    const edit: JsonObject = { oldString: "alpha", newString: String.raw`literal\n\t\"\\` };
    const edits = label === "stringified array" ? JSON.stringify([edit]) : edit;
    const f = await runCase({ path: "fixture.txt", edits });
    expectSuccess(f, { path: "fixture.txt", edits: [edit] }, `${String(edit["newString"])}\nbeta\n`);
  });

  it("R3: an explicit empty replacement remains a deletion", async () => {
    const edit: JsonObject = { oldString: "alpha", newString: "" };
    const f = await runCase({ path: "fixture.txt", edits: edit });
    expectSuccess(f, { path: "fixture.txt", edits: [edit] }, "\nbeta\n");
  });

  it("R3: per-edit replaceAll is preserved, not inferred", async () => {
    const edit: JsonObject = { ...EDIT, replaceAll: true };
    const f = await runCase({ path: "fixture.txt", edits: JSON.stringify([edit]) }, { source: "alpha alpha\n" });
    expectSuccess(f, { path: "fixture.txt", edits: [edit] }, "ALPHA ALPHA\n");
    expect(f.result.content).toMatchObject({ replacements: 2 });
  });

  it("R4: approval denial still sees canonical arguments and performs zero reads or writes", async () => {
    const f = await runCase({ path: "fixture.txt", edits: JSON.stringify([EDIT]) }, { denyApproval: true });
    expect(f.result.ok).toBe(false);
    expect(f.approvals).toEqual([INPUT]);
    expect(f.authorized).toEqual([]);
    expect(f.bodyInputs).toEqual([]);
    expect(f.reads).toEqual([]);
    expect(f.writes).toEqual([]);
  });

  it("R5: authorization denial remains effective after normalization", async () => {
    const f = await runCase({ path: "fixture.txt", edits: EDIT }, { denyAuthorization: true });
    expect(f.result).toMatchObject({ ok: false, metadata: { preActionDenied: true } });
    expect(f.approvals).toEqual([INPUT]);
    expect(f.authorized).toEqual([INPUT]);
    expect(f.bodyInputs).toEqual([]);
    expect(f.reads).toEqual([]);
    expect(f.writes).toEqual([]);
  });

  it("R6: a missing later anchor reaches the unchanged planner and leaves all bytes intact", async () => {
    const edits = [EDIT, { oldString: "not-present", newString: "replacement" }];
    const f = await runCase({ path: "fixture.txt", edits: JSON.stringify(edits) });
    expect(f.result.content).toMatchObject({ ok: false, error: expect.any(String) });
    expect(f.bodyInputs).toEqual([{ path: "fixture.txt", edits }]);
    expect(f.reads).toEqual(["fixture.txt"]);
    expect(f.writes).toEqual([]);
    expect(f.contents).toBe(BASE);
  });

  it("R7: recovery composes after host middleware and records both argument editors", async () => {
    const middleware: RuntimeMiddleware = {
      name: "host-container",
      beforeTool: (call) => ({ arguments: { ...call.arguments, edits: JSON.stringify(call.arguments["edits"]) } })
    };
    const f = await runCase(INPUT, { middleware: [middleware] });
    expectSuccess(f, INPUT, "ALPHA\nbeta\n");
    expect(f.result.metadata?.["argumentsEditedBy"]).toEqual(["host-container", MARKER]);
  });

  it("R8: a padded path is passed to all gates and the sandbox without repair", async () => {
    const path = " fixture.txt ";
    const f = await runCase({ path, edits: EDIT });
    expectSuccess(f, { path, edits: [EDIT] }, "ALPHA\nbeta\n");
  });

  const nativeForms: Array<[string, JsonObject]> = [
    ["native array", INPUT],
    ["top-level pair", { path: "fixture.txt", ...EDIT }],
    ["empty-array pair fallback", { path: "fixture.txt", edits: [], ...EDIT }],
    // Preserve the pre-existing array-wins contract, not a new recovery of ambiguous containers.
    ["native array precedence", { ...INPUT, oldString: "beta", newString: "ignored" }]
  ];
  it.each(nativeForms)("C1: %s keeps the existing contract and is not marked normalized", async (_label, args) => {
    const f = await runCase(args);
    expectSuccess(f, args, "ALPHA\nbeta\n");
    expect(f.result.metadata?.["argumentsEditedBy"]).toBeUndefined();
  });

  const rejected: Array<[string, JsonObject]> = [
    ["malformed JSON", { path: "fixture.txt", edits: "[{" }],
    ["stringified object", { path: "fixture.txt", edits: JSON.stringify(EDIT) }],
    ["double serialization", { path: "fixture.txt", edits: JSON.stringify(JSON.stringify([EDIT])) }],
    ["JSON null", { path: "fixture.txt", edits: "null" }],
    ["empty stringified array", { path: "fixture.txt", edits: "[]" }],
    ["primitive member", { path: "fixture.txt", edits: "[3]" }],
    ["null member", { path: "fixture.txt", edits: "[null]" }],
    ["nested array", { path: "fixture.txt", edits: JSON.stringify([[EDIT]]) }],
    ["missing replacement", { path: "fixture.txt", edits: { oldString: "alpha" } }],
    ["missing anchor", { path: "fixture.txt", edits: { newString: "ALPHA" } }],
    ["empty anchor", { path: "fixture.txt", edits: { oldString: "", newString: "ALPHA" } }],
    ["wrong replacement type", { path: "fixture.txt", edits: { oldString: "alpha", newString: 0 } }],
    ["wrong replaceAll type", { path: "fixture.txt", edits: { ...EDIT, replaceAll: "true" } }],
    ["unknown edit field", { path: "fixture.txt", edits: { ...EDIT, replacement: "ignored" } }],
    ["unknown field in encoded edit", { path: "fixture.txt", edits: JSON.stringify([{ ...EDIT, extra: 1 }]) }],
    ["native unknown edit field", { path: "fixture.txt", edits: [{ ...EDIT, extra: 1 }] }],
    ["unknown root field", { path: "fixture.txt", edits: EDIT, extra: 1 }],
    ["conflicting encoded batch and top-level pair", { path: "fixture.txt", edits: JSON.stringify([EDIT]), ...EDIT }],
    ["conflicting single object and top-level anchor", { path: "fixture.txt", edits: EDIT, oldString: "alpha" }],
    ["ambiguous root replaceAll", { path: "fixture.txt", edits: EDIT, replaceAll: true }],
    ["missing path", { edits: EDIT }],
    ["numeric path", { path: 42, edits: EDIT }],
    ["over recovery character cap", { path: "fixture.txt", edits: JSON.stringify([EDIT]).padStart(1_000_001, " ") }]
  ];
  it.each(rejected)("C2: %s is refused without reads, writes, or approval", async (_label, args) => {
    expectPreflightFailure(await runCase(args));
  });

  it("C3: a provider parse error is not repaired even when its partial arguments look recoverable", async () => {
    const f = await runCase({ path: "fixture.txt", edits: EDIT }, { argumentsError: "fixture parse failure" });
    expectPreflightFailure(f);
    expect(f.result.error).toContain("fixture parse failure");
    expect(f.result.metadata?.["argumentsEditedBy"]).toBeUndefined();
  });

  it.each(["edit_file", "custom_editor"])("C4: an unstamped %s tool does not gain container recovery", async (name) => {
    const custom = defineTool({
      name, description: "Strict custom editor fixture", inputSchema: builtInEdit().inputSchema,
      async execute() { throw new Error("An unnormalized input must never enter this tool"); }
    });
    const f = await runCase({ path: "fixture.txt", edits: JSON.stringify([EDIT]) }, { tool: custom });
    expectPreflightFailure(f);
    expect(f.result.metadata?.["argumentsEditedBy"]).toBeUndefined();
  });

  it("C5: an unrelated tool's legitimate string-valued edits field is untouched", async () => {
    const custom = defineTool({
      name: "echo_container", description: "Echo fixture",
      inputSchema: { type: "object", properties: { edits: { type: "string" } }, required: ["edits"], additionalProperties: false },
      async execute(input) { return { edits: input["edits"]! }; }
    });
    const args = { edits: JSON.stringify([EDIT]) };
    const f = await runCase(args, { tool: custom });
    expect(f.result).toMatchObject({ ok: true, content: args });
    expect(f.bodyInputs).toEqual([args]);
    expect(f.result.metadata?.["argumentsEditedBy"]).toBeUndefined();
    expect(f.writes).toEqual([]);
  });

  it("C6: direct registry validation stays strict; recovery belongs to the runtime middleware", () => {
    const registry = new ToolRegistry({ validateInput: true }).register(builtInEdit());
    expect(registry.validateExecution("edit_file", INPUT)).toBeUndefined();
    expect(registry.validateExecution("edit_file", { path: "fixture.txt", edits: EDIT })).toMatchObject({ ok: false });
    expect(registry.validateExecution("edit_file", { path: "fixture.txt", edits: JSON.stringify([EDIT]) })).toMatchObject({ ok: false });
  });
});
