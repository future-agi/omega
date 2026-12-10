// How-to: let a model call tools by writing code. Each `### Step` on the page includes one range of this
// file, in page order. `codeActAgent` comes from `@omega/core` with the rest of the runtime; the
// stand-in model at the end replays a model so the check runs offline.
import { codeActAgent, LocalSandbox, runAgent, type JsonObject, type ModelProvider, type ModelResponse, type ToolApprovalHandler, type ToolDefinition } from "@omega/core";

// Step 1: define the tools the code can call.
export const addTool: ToolDefinition = {
  name: "add",
  description: "Add two numbers.",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"], additionalProperties: false },
  annotations: { risk: "low", approval: { mode: "never", reason: "Pure arithmetic." } }, // (1)
  execute: (input: JsonObject) => (input.a as number) + (input.b as number)
};

// Step 2: build the sandbox the code runs in.
export function workspaceSandbox(workspace: string) {
  return new LocalSandbox({ mode: "local", root: workspace, inheritEnv: false, commandAllowlist: ["node"] }); // (1)
}

// Step 3: make the agent and run it.
export const logApproval: ToolApprovalHandler = (request) => {
  console.log(`approve ${request.toolName}`); // (1)
  return { approved: true, reviewerId: "log" };
};

export async function main(workspace: string, providers?: ModelProvider[]) {
  const agent = codeActAgent({ model: "stand-in", tools: [addTool], maxToolCalls: 10 }); // (1)
  const result = await runAgent(agent, "What is 1 + 2, plus 10?", {
    ...(providers === undefined ? {} : { providers }),
    sandboxFactory: () => workspaceSandbox(workspace),
    approveTool: logApproval // (2)
  });
  console.log(`answer: ${result.content}`);
  return result;
}

// The stand-in model for the check: it writes the code, then answers from what the code returned.
export function standInModel(): ModelProvider[] {
  let turn = 0;
  return [{
    id: "stand-in",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      if (turn === 1) {
        const code = "const sum = await tools.add({ a: 1, b: 2 });\nconst total = await tools.add({ a: sum, b: 10 });\nconsole.log(`sum ${sum}, total ${total}`);\nreturn total;";
        return { content: "", toolCalls: [{ id: "c1", name: "code_act", arguments: { code } }] };
      }
      return { content: "The total is 13." };
    }
  }];
}
