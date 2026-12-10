// How-to "Call an HTTP endpoint": five request tools for an API with no OpenAPI document, limited to
// one origin, with a header sent to that origin only and a person asked before every write. Each
// `### Step` on the page includes one range of this file, in order.
import { createRequestsToolkit, runAgent, type RequestsToolkitOptions } from "@omega/core";

// Step 1: allow one origin and build the tools.
export function ordersTools(transport: Pick<RequestsToolkitOptions, "fetch" | "resolve"> = {}) {
  return createRequestsToolkit({
    allowedDomains: ["https://orders.example.com"], // (1)
    domainHeaders: { "https://orders.example.com": { "x-api-key": process.env.ORDERS_API_KEY ?? "" } }, // (2)
    timeoutMs: 10_000, // (3)
    ...transport
  });
}

// Step 2: run the agent, and ask before every write.
export async function main(transport?: Pick<RequestsToolkitOptions, "fetch" | "resolve">) {
  const tools = ordersTools(transport);
  console.log(`tools: ${tools.map((t) => `${t.name} (${t.annotations?.approval?.mode})`).join(", ")}`);
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look the order up before you change it, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools
    },
    "Order A-2 arrived broken. Refund it in full.",
    {
      approveTool: (request) => { // (1)
        console.log(`approval asked: ${request.toolName} ${JSON.stringify(request.arguments)}`);
        return { approved: true, reviewerId: "support-lead" };
      }
    }
  );
  for (const call of result.toolResults) {
    const response = call.content as { status: number; body: string };
    console.log(`${call.name} -> ${response.status} ${response.body}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
