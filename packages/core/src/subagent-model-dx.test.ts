import { describe, expect, it } from "vitest";
import { agent, createAgentTool, createOmega, OmegaModelSelectionError, ToolRegistry } from "./index.js";
import { NoopSandbox } from "./sandbox.js";
import { resolveSubagentModel } from "./subagent-model.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, RunOutput, ToolExecutionContext } from "./types.js";

const toolName = "ask_researcher";
const parentModel = "lead-model";
const childModel = "researcher-model";
const fixedModel = "cheap-model";
const inputSchema: JsonObject = { type: "object", properties: { question: { type: "string" } }, required: ["question"] };
const toolInput = { question: "What did you find?" };

function fixture() {
  const child = scriptedModel({ id: childModel, turns: ["The researcher answered."] });
  const spec = agent({ id: "researcher", name: "Researcher", model: child.id, instructions: "Answer.", memory: false });
  const options = {
    app: createOmega({ providers: [child], agents: [spec], autoTracing: false }),
    agentId: "researcher",
    name: toolName,
    description: "Ask the researcher.",
    inputSchema,
    mapInput: (input: JsonObject) => String(input.question),
    selectOutput: (output: RunOutput) => String(output.content)
  };
  return { child, options };
}

function context(): ToolExecutionContext {
  return {
    runId: "parent-run", traceId: "parent-trace", sessionId: "parent-session",
    agent: { id: "lead", name: "Lead", model: parentModel, instructions: "Delegate." },
    sandbox: new NoopSandbox(), remember: async () => undefined, learn: async () => undefined
  };
}

const optionError = (option: "inputSchema" | "selectOutput") =>
  new RegExp(`Invalid options for agent tool "${toolName}"[^\\n]*\\b${option}\\b`);

describe("subagent model developer errors", () => {
  it("counts the entries omitted from a long allowed-list refusal", () => {
    const modelIds = Array.from({ length: 8 }, (_, index) => `m${index + 1}`);
    expect(() => resolveSubagentModel({
      policy: { mode: "allowed-list", modelIds }, modelId: fixedModel, parentModel, configured: []
    })).toThrow(expect.objectContaining({
      code: "subagent_model_not_allowed",
      message: `Subagent model "${fixedModel}" is not in the allowed list: m1, m2, m3, m4, m5 and 3 more.`
    }));
  });

  it("names selectOutput when an app-backed agent tool omits it", async () => {
    const { options } = fixture();
    const incomplete: Partial<typeof options> = { ...options };
    delete incomplete.selectOutput;
    // At CARRIED the missing selector surfaces when the tool call tries to select the child's output.
    await expect((async () => {
      const tool = createAgentTool(incomplete as typeof options);
      return tool.execute(toolInput, context());
    })()).rejects.toThrow(optionError("selectOutput"));
  });

  it("names inputSchema when an app-backed agent tool omits it", () => {
    const { options } = fixture();
    const incomplete: Partial<typeof options> = { ...options };
    delete incomplete.inputSchema;
    // At CARRIED the missing schema surfaces when the tool is registered, before it can be called.
    expect(() => new ToolRegistry().register(createAgentTool(incomplete as typeof options)))
      .toThrow(optionError("inputSchema"));
  });

  it.each([
    { mode: "fixed", missing: fixedModel, run: { subagentModelPolicy: { mode: "fixed" }, subagentModelId: fixedModel } },
    { mode: "inherit", missing: parentModel, run: { subagentModelPolicy: { mode: "inherit" } } }
  ] as const)("explains child app registration under $mode when only the parent has the effective model", async ({ missing, run }) => {
    const { options } = fixture();
    const parent = scriptedModel({ id: parentModel, turns: [
      { toolCalls: [{ id: "research-call", name: toolName, arguments: toolInput }] }
    ] });
    const parentOnlyFixed = scriptedModel({ id: fixedModel, turns: ["This model belongs to the parent app."] });
    const lead = agent({ id: "lead", name: "Lead", model: parent.id, instructions: "Delegate.", memory: false, tools: [createAgentTool(options)] });
    const app = createOmega({ providers: [parent, parentOnlyFixed], agents: [lead], autoTracing: false });

    const error = await app.run("lead", "Research this.", run).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaModelSelectionError);
    expect(error).toMatchObject({ code: "model_unknown", model: missing });
    expect((error as Error).message).toContain(`the app passed to createAgentTool({ app, agentId }) does not register "${missing}"`);
    expect((error as Error).message).toContain("registering it only on the parent app is not enough");
  });
});
