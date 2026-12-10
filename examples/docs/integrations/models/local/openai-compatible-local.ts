// Run a small local model through an OpenAI-compatible /v1 server, such as Ollama's /v1 or a LiteLLM
// proxy: a plain answer, a tool call, a streamed answer and a JSON-schema answer. Prints what each
// step returned. With Ollama running:
//   ollama pull qwen2.5:0.5b
//   node --import tsx examples/docs/integrations/models/local/openai-compatible-local.ts
import { agent, chatCompletionsModel, createOmega, jsonObjectOutput, runAgent, tool } from "@omega/core";

export async function main(baseUrl = "http://localhost:11434/v1", model = "qwen2.5:0.5b", apiKey?: string) {
  const local = chatCompletionsModel({
    id: "local", // (1)
    baseUrl, // (2)
    model, // (3)
    ...(apiKey !== undefined ? { apiKey } : {}), // (4)
    nativeStructuredOutput: true // (5)
  });
  const lines: string[] = [];

  // 1. A plain answer.
  const plain = await runAgent(
    { name: "Helper", instructions: "Answer in one short sentence.", model: local.id, temperature: 0 },
    "What is the capital of Portugal?",
    { providers: [local] }
  );
  lines.push(`chat: ${String(plain.content).trim()}`);

  // 2. A tool call.
  const calls: string[] = [];
  const getOrderStatus = tool({
    name: "get_order_status",
    description: "Status of one order, by its id such as A-1001.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      calls.push(JSON.stringify({ orderId }));
      return { orderId, status: "shipped" };
    }
  });
  const withTool = await runAgent(
    { name: "Orders", instructions: "Use get_order_status to look orders up.", model: local.id, temperature: 0, tools: [getOrderStatus] },
    "What is the status of order A-1001?",
    { providers: [local] }
  );
  lines.push(`tool calls: ${calls.length === 0 ? "none" : calls.map((args) => `get_order_status ${args}`).join(", ")}`);
  lines.push(`tool answer: ${String(withTool.content).trim()}`);

  // 3. A streamed answer.
  let deltas = 0;
  let streamed = "";
  await runAgent(
    { name: "Helper", instructions: "Answer in one short sentence.", model: local.id, temperature: 0 },
    "Name one primary colour.",
    {
      providers: [local],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            deltas += 1;
            streamed += event.content;
          }
        }
      }
    }
  );
  lines.push(`stream: ${deltas} text deltas: ${streamed.trim()}`);

  // 4. An answer that must match a JSON Schema, sent as response_format.
  const app = createOmega({
    providers: [local],
    agents: [
      agent({
        name: "Extractor",
        instructions: "Return the city and its country.",
        model: local.id,
        temperature: 0,
        output: jsonObjectOutput({ city: { type: "string" }, country: { type: "string" } }) // (6)
      })
    ]
  });
  const structured = await app.runJson("Lisbon is lovely in May.");
  lines.push(`structured: ${JSON.stringify(structured.value)}`);

  for (const line of lines) console.log(line);
  return { lines, calls, deltas, value: structured.value };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3], process.env.LOCAL_API_KEY);
