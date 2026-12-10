import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolDefinition
} from "./index.js";

type Annotations = NonNullable<ToolDefinition["annotations"]>;

let uniqueName = 0;

class ScriptedProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly id: string, private readonly script: readonly (readonly string[])[]) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const index = this.requests.length;
    this.requests.push(request);
    const calls = this.script[index];
    if (calls === undefined) return { content: "Done." };
    return {
      content: "Working.",
      toolCalls: calls.map((name, n) => ({ id: `call-${index}-${n}`, name, arguments: {} }))
    };
  }
}

async function run(annotations: Annotations, script: readonly string[], withWriter = false) {
  uniqueName += 1;
  const toolName = `status_snapshot_${uniqueName}`;
  let executions = 0;
  const provider = new ScriptedProvider(
    `repeat-ro-model-${uniqueName}`,
    script.map((entry) => [entry === "read" ? toolName : "write_state"])
  );
  const tools = new ToolRegistry().register(defineTool({
    name: toolName,
    description: "Returns a passive snapshot.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations,
    execute: () => {
      executions += 1;
      return { state: "ready" };
    }
  }));
  if (withWriter) {
    tools.register(defineTool({
      name: "write_state",
      description: "Changes state.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => ({ changed: true })
    }));
  }
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools });
  const output = await runtime.run({
    id: `repeat-ro-agent-${uniqueName}`,
    name: "Repeat readOnly agent",
    instructions: "Inspect and answer.",
    model: provider.id,
    tools: withWriter ? [toolName, "write_state"] : [toolName],
    sandbox: { mode: "none" }
  }, { input: "Report status.", sessionId: `repeat-ro-session-${uniqueName}` });
  return { output, provider, toolName, executions: () => executions };
}

const REUSE = "reuse-until-mutation" as const;

describe("repeatPolicy on a readOnly tool without idempotent", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a readOnly tool with repeatPolicy and no idempotent answers an exact repeat without running it", async () => {
    const { output, executions } = await run({ readOnly: true, repeatPolicy: REUSE }, ["read", "read"], true);
    expect(executions()).toBe(1);
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true, repeatPolicy: REUSE, priorCallId: "call-0-0" },
      content: { protocol: "omega-runtime-tool-repeat-guard/v0", repeated: true }
    });
  });

  it("a closed no-argument readOnly tool with repeatPolicy and no idempotent is used up after it answers", async () => {
    const { provider, toolName } = await run({ readOnly: true, repeatPolicy: REUSE }, ["read"]);
    // The schema stays provider-visible (replay needs it); the used-up tool set turns the next request into a finalization.
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toContain(toolName);
    expect(provider.requests[1]?.toolChoice).toBe("none");
  });

  it("registering a readOnly tool with repeatPolicy and no idempotent emits no OMEGA_TOOL_REPEAT_POLICY_INACTIVE warning", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    uniqueName += 1;
    new ToolRegistry().register(defineTool({
      name: `quiet_reader_${uniqueName}`,
      description: "reader",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true, repeatPolicy: REUSE },
      execute: () => ({ ok: true })
    }));
    expect(warn).not.toHaveBeenCalled();
  });

  it("idempotent: false turns the guard off and still warns", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const { output, executions } = await run({ readOnly: true, idempotent: false, repeatPolicy: REUSE }, ["read", "read"], true);
    expect(executions()).toBe(2);
    expect(output.toolResults[1]?.metadata).not.toHaveProperty("repeatSuppressed");
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ code: "OMEGA_TOOL_REPEAT_POLICY_INACTIVE" });
  });

  it("a tool that is not readOnly never suppresses a repeat, and registering it warns", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const { executions } = await run({ idempotent: true, repeatPolicy: REUSE }, ["read", "read"], true);
    expect(executions()).toBe(2);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ code: "OMEGA_TOOL_REPEAT_POLICY_INACTIVE" });
  });

  it("a write between two reads resets the guard", async () => {
    const { executions } = await run({ readOnly: true, repeatPolicy: REUSE }, ["read", "write", "read"], true);
    expect(executions()).toBe(2);
  });
});
