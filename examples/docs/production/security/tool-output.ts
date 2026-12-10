// A tool result reaches the model as the tool returned it. projectResultForModel is where you take
// out what the model must not read.
import { runAgent, tool, type JsonValue } from "@omega/core";

type Customer = { customerId: string; name: string; plan: string; resetToken: string };

const withoutToken = (output: JsonValue) => {
  const { resetToken: _hidden, ...rest } = output as Customer;
  return rest;
};

export async function main(project = true) {
  const lookupCustomer = tool({
    name: "lookup_customer",
    description: "Look up a customer by id.",
    inputSchema: { customerId: "string" },
    execute: ({ customerId }: { customerId: string }) => ({
      customerId,
      name: "Ana Silva",
      plan: "pro",
      resetToken: "reset-4471" // (1)
    }),
    ...(project ? { projectResultForModel: withoutToken } : {}) // (2)
  });
  return runAgent(
    {
      name: "Support",
      instructions: "Look the customer up, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [lookupCustomer]
    },
    "Which plan is customer C-7 on?"
  );
}

if (process.argv[1] === import.meta.filename) await main();
