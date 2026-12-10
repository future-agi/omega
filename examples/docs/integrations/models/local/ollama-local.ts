// Run a small local model through Ollama's native /api/chat: a plain answer, a tool call, a
// streamed answer and a JSON-schema answer. Prints what each step returned, so you can see what
// your model does before you build on it. With Ollama running:
//   ollama pull qwen2.5:0.5b
//   node --import tsx examples/docs/integrations/models/local/ollama-local.ts
import { createOllamaChatProvider, runAgent, tool } from "@omega/core";

export async function main(baseUrl = "http://localhost:11434", model = "qwen2.5:0.5b") {
  const options = { temperature: 0, seed: 7 }; // (1)
  const chat = createOllamaChatProvider({ baseUrl, model, numCtx: 4096, options }); // (2)
  const lines: string[] = [];

  // 1. A plain answer.
  const plain = await runAgent(
    { name: "Helper", instructions: "Answer in one short sentence.", model: chat.id },
    "What is the capital of Portugal?",
    { providers: [chat] }
  );
  lines.push(`chat: ${String(plain.content).trim()}`);

  // 2. A tool call.
  const calls: string[] = [];
  const getOrderStatus = tool({
    name: "get_order_status",
    description: "Status of one order, by its id such as A-1001.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      calls.push(JSON.stringify({ orderId })); // (3)
      return { orderId, status: "shipped" };
    }
  });
  const withTool = await runAgent(
    { name: "Orders", instructions: "Use get_order_status to look orders up.", model: chat.id, tools: [getOrderStatus] },
    "What is the status of order A-1001?",
    { providers: [chat] }
  );
  lines.push(`tool calls: ${calls.length === 0 ? "none" : calls.map((args) => `get_order_status ${args}`).join(", ")}`);
  lines.push(`tool answer: ${String(withTool.content).trim()}`);

  // 3. A streamed answer.
  let deltas = 0;
  let streamed = "";
  await runAgent(
    { name: "Helper", instructions: "Answer in one short sentence.", model: chat.id },
    "Name one primary colour.",
    {
      providers: [chat],
      run: {
        onModelStreamEvent: (event) => { // (4)
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            deltas += 1;
            streamed += event.content;
          }
        }
      }
    }
  );
  lines.push(`stream: ${deltas} text deltas: ${streamed.trim()}`);

  // 4. An answer that must match a JSON Schema.
  const json = createOllamaChatProvider({
    baseUrl,
    model,
    numCtx: 4096,
    options,
    id: `ollama-json/${model}`,
    format: { // (5)
      type: "object",
      properties: { city: { type: "string" }, country: { type: "string" } },
      required: ["city", "country"]
    }
  });
  const structured = await runAgent(
    { name: "Extractor", instructions: "Return the city and its country as JSON.", model: json.id },
    "Lisbon is lovely in May.",
    { providers: [json] }
  );
  const value = JSON.parse(String(structured.content)) as { city: string; country: string }; // (6)
  lines.push(`structured: ${JSON.stringify(value)}`);
  lines.push(`usage (structured call): ${structured.usage?.inputTokens} input, ${structured.usage?.outputTokens} output tokens`);

  for (const line of lines) console.log(line);
  return { lines, calls, deltas, value };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
