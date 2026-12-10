// What runJson checks. Every violation is collected into one error; `pattern` is shown to the
// model and checked.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

export async function main() {
  const stockLine = jsonObjectOutput({
    sku: { type: "string", pattern: "^SKU-[0-9]+$" },
    quantity: { type: "integer", minimum: 1 },
    tags: { type: "array", items: { type: "string" }, maxItems: 2 },
    status: { type: "string", enum: ["open", "closed"] }
  });
  const stock = agent({
    name: "Stock",
    instructions: "Extract the stock line.",
    model: "openai:gpt-4o-mini"
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [stock]
  });

  const broken = await app
    .runJson("Line: banana, none left, tags a b c, pending.", { output: stockLine })
    .catch((error: Error) => error.message); // (1)
  const patternOnly = await app
    .runJson("Line: banana, 3 left.", { output: stockLine })
    .catch((error: Error) => error.message); // (2)
  return { broken, patternOnly };
}

if (process.argv[1] === import.meta.filename) await main();
