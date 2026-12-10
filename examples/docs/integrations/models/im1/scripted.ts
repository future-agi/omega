import { messageToText, runAgent, tool } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

const add = tool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { a: "number", b: "number" },
  execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
});

export async function main() {
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "call_1", name: "add", arguments: { a: 27, b: 15 } }] }, // (1)
      "27 + 15 = 42." // (2)
    ]
  });
  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: model.id, tools: [add] }, // (3)
    "What is 27 + 15?",
    { providers: [model] }
  );
  const seen = model.requests.map((request, n) => {
    return `call ${n + 1} saw: ${messageToText(request.messages.at(-1))}`; // (4)
  });
  return { answer: result.content, seen }; // (5)
}

if (process.argv[1] === import.meta.filename) {
  const { answer, seen } = await main();
  console.log([...seen, `answer: ${answer}`].join("\n"));
}
