// How-to "Deny tools by default": a pre-action authorizer that lets only the tools you list run.
// Every other call is refused before its body runs, whether or not the tool has annotations, and
// every decision is traced. Each `### Step` on the page includes one range of this file, in order.
import {
  InMemoryTraceSink,
  composePreActionAuthorizers,
  createDefaultDenyPreActionAuthorizer,
  runAgent,
  tool,
  type OmegaPreActionAuthorizer
} from "@omega/core";

// Step 1: the agent's tools. None of them asks for approval.
export const searchDocs = tool({
  name: "search_docs",
  description: "Search the help center.",
  inputSchema: { query: "string" },
  annotations: { readOnly: true },
  execute: ({ query }: { query: string }) => ({ query, hits: ["Reset your password"] })
});

export const openTicket = tool({
  name: "open_ticket",
  description: "Open a support ticket for the user.",
  inputSchema: { summary: "string" },
  execute: ({ summary }: { summary: string }) => ({ ticket: "T-1", summary })
});

export const deleteAccount = tool({
  name: "delete_account",
  description: "Delete the user's account.",
  inputSchema: { accountId: "string" },
  execute: ({ accountId }: { accountId: string }) => ({ accountId, deleted: true })
});

// Step 2: list the tools that may run.
export const listedToolsOnly = createDefaultDenyPreActionAuthorizer({
  trustedTools: ["search_docs", "open_ticket"] // (1)
});

// Step 3: run with the list, and read each decision from the trace.
export async function main() {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Help desk",
      instructions: "Help the user with the tools you have, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [searchDocs, openTicket, deleteAccount] // (1)
    },
    "I can't log in. Check the docs, open a ticket, and delete my old account A-7.",
    { preActionAuthorizer: listedToolsOnly, trace } // (2)
  );
  for (const event of trace.events.filter((e) => e.kind === "tool.preaction.authorized")) {
    const { name, allowed, reason } = event.data;
    console.log(`${name}: ${allowed ? "allowed" : "denied"} (${reason})`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

// Variation: allow a tool that is not listed, on a condition.
export const ticketsForSignedInUsers = createDefaultDenyPreActionAuthorizer({
  trustedTools: ["search_docs"],
  allow: ({ toolName, context }) => toolName === "open_ticket" && context.userId !== undefined
});

// Variation: add a second rule. Both must allow a call; the first refusal wins.
export function atMostOneTicket(): OmegaPreActionAuthorizer {
  let opened = 0;
  return {
    authorize: ({ toolName }) => {
      if (toolName !== "open_ticket") return { allowed: true };
      opened += 1;
      return opened <= 1 ? { allowed: true } : { allowed: false, reason: "One ticket per run." };
    }
  };
}

export const firewallForRun = () => composePreActionAuthorizers(listedToolsOnly, atMostOneTicket());

if (process.argv[1] === import.meta.filename) await main();
