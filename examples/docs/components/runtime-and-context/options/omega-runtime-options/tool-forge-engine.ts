// toolForgeEngine: offers the model a tool that writes new tools (forge_tool; improve_tool too when
// the forge can repair), and adopts a forged tool only when its own tests pass. The codegen is a model of your choosing.
import {
  RuntimeToolForge,
  createIterativeCodegenFromProvider,
  createProviderFromModel,
  runAgent,
  tool
} from "@omega/core";

const lookup = tool({
  name: "lookup",
  description: "Look up a record by id.",
  inputSchema: { id: "string" },
  execute: ({ id }: { id: string }) => ({ id, found: true })
});

export async function main() {
  const codegenModel = createProviderFromModel("openai:gpt-4o-mini");
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(codegenModel, { // (1)
      id: "codegen",
      name: "Tool writer",
      instructions: "Write small, tested tools.",
      model: codegenModel.id
    })
  });
  return runAgent(
    { name: "Builder", instructions: "Use your tools.", model: codegenModel.id, tools: [lookup] },
    "What tools do you have?",
    { toolForgeEngine: forge } // (2)
  );
}

if (process.argv[1] === import.meta.filename) await main();
