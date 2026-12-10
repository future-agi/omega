import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./index.js";

// Run middleware and approve-with-edits on the same call. Order: a `beforeTool` middleware edits the
// model's arguments, the approval handler is shown that edit and may edit it again, and the call runs
// with the approver's arguments. Everything after the approval (afterTool, the result's metadata and
// the completion evidence an answer's claims are checked against) sees the call that ran.

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "mw-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const call = (id: string, name: string, args: JsonObject): ToolCall => ({ id, name, arguments: args });

const baseAgent: AgentSpec = {
  id: "ops",
  name: "Ops",
  instructions: "Do what you are asked.",
  model: "mw-model",
  tools: ["lookup_order"],
  sandbox: { mode: "none" }
};

describe("run middleware with an approval that edits the call", () => {
  it("shows the approver the beforeTool edit, runs the approver's edit, and gives afterTool the call that ran", async () => {
    const ran: JsonObject[] = [];
    const shown: JsonObject[] = [];
    const afterToolCalls: JsonObject[] = [];
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: " a-1 " })] },
      { content: "It shipped." }
    ]);
    const lookup = defineTool({
      name: "lookup_order",
      description: "Look up an order.",
      inputSchema: {
        type: "object",
        properties: { orderId: { type: "string" } },
        required: ["orderId"],
        additionalProperties: false
      },
      annotations: { approval: { mode: "always" } },
      async execute(input: JsonObject) {
        const { callId: _callId, ...args } = input;
        ran.push(args);
        return { orderId: String(input["orderId"]), status: "shipped" };
      }
    });
    const normalize: RuntimeMiddleware = {
      name: "normalize-ids",
      beforeTool: (toolCall) => ({ arguments: { orderId: String(toolCall.arguments["orderId"]).trim().toUpperCase() } }),
      afterTool: (result, context) => {
        afterToolCalls.push(context.call.arguments);
        return result;
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry({ validateInput: true }).register(lookup),
      trace: new InMemoryTraceSink(),
      middleware: [normalize],
      approveTool: (request) => {
        shown.push(request.arguments);
        return { approved: true, arguments: { orderId: "A-2" }, reviewerId: "ops-lead" };
      }
    });

    const output = await runtime.run(baseAgent, { input: "Where is a-1?" });

    expect(shown).toEqual([{ orderId: "A-1" }]);
    expect(ran).toEqual([{ orderId: "A-2" }]);
    expect(afterToolCalls).toEqual([{ orderId: "A-2" }]);
    const metadata = output.toolResults[0]!.metadata ?? {};
    expect(metadata["argumentsEditedBy"]).toEqual(["normalize-ids"]);
    expect(metadata["approval"]).toMatchObject({ argumentsEdited: true, changedArgumentKeys: ["orderId"], reviewerId: "ops-lead" });
  });

  it("checks an answer's executed-command claim against the command the approver's edit ran", async () => {
    const proof = JSON.stringify({ verificationCommand: "npm test", verificationCommandExecuted: true });
    const provider = scripted([
      { content: "", toolCalls: [call("t1", "terminal.exec", { cmd: "npm test" })] },
      { content: proof }
    ]);
    const ran: string[] = [];
    const terminal = defineTool({
      name: "terminal.exec",
      description: "Execute a terminal command.",
      inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      annotations: { approval: { mode: "always" } },
      async execute(input: JsonObject) {
        ran.push(String(input["cmd"]));
        return { exitCode: 0, timedOut: false, stdout: "ok" };
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(terminal),
      approveTool: () => ({ approved: true, arguments: { cmd: "npm run test:quick" } }),
      adversarialVerify: {
        verifier: { verify: () => { throw new Error("a claim the evidence contradicts is refuted before the verifier"); } },
        // This assertion exercises rejection, not the default deliver-refuted judgement policy.
        exhaustion: "fail_closed",
        maxRetries: 0
      }
    });

    await expect(runtime.run({ ...baseAgent, tools: ["terminal.exec"] }, { input: "Run the tests." })).rejects.toThrow(
      "this exact terminal command was not run: npm test"
    );
    expect(ran).toEqual(["npm run test:quick"]);
  });
});
