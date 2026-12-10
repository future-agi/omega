// RunAgentOptions: `preActionAuthorizer`. Asked before every tool call, annotated or not; a denial
// means the tool never runs and the model receives a blocked result.
import { runAgent } from "@omega/core";
import { lookupOrder } from "./order-tools.ts";

export async function main() {
  const seen: string[] = [];
  const support = {
    name: "Support",
    instructions: "Call lookup_order.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  };
  const result = await runAgent(support, { input: "Where is order B-7?", userId: "guest" }, {
    preActionAuthorizer: {
      authorize: ({ toolName, context }) => {
        seen.push(`${toolName} for ${context.userId}`);
        return context.userId === "guest"
          ? { allowed: false, reason: "guests cannot look up orders" } // (1)
          : { allowed: true, leaseId: `lease-${toolName}` };
      }
    }
  });
  return { result, seen };
}

if (process.argv[1] === import.meta.filename) await main();
