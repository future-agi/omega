// How-to "Run the cookbook on your provider", variation "A team on several providers": a support
// desk whose agents run on three vendors, with tools, an approval gate, memory and one budget.
import {
  agent,
  createOmega,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  InMemoryMemoryStore,
  tool,
  type MemoryRecord,
  type ToolApprovalHandler
} from "@omega/core";

// Step 1: a model per role, or OMEGA_LIVE_MODEL=<vendor>:<model> for every role.
export function deskModels(env: NodeJS.ProcessEnv = process.env) {
  const one = env.OMEGA_LIVE_MODEL; // (1)
  return {
    triage: one ?? "groq:openai/gpt-oss-120b", // (2)
    billing: one ?? "anthropic:claude-sonnet-4-6",
    notes: one ?? "openai:gpt-4o-mini"
  };
}

// Step 2: the billing tools. A refund moves money, so it waits for the refund policy.
const INVOICES: Record<string, number[]> = { "INV-7": [19, 19], "INV-8": [240] };

const lookupInvoice = tool({
  name: "lookup_invoice",
  description: "The charges made for one invoice, in dollars.",
  inputSchema: { invoiceId: "string" },
  execute: ({ invoiceId }: { invoiceId: string }) => ({
    invoiceId,
    charges: INVOICES[invoiceId] ?? []
  })
});

const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an amount to the card an invoice was paid with.",
  inputSchema: { invoiceId: "string", amount: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } }, // (1)
  execute: ({ invoiceId, amount }: { invoiceId: string; amount: number }) => ({
    invoiceId,
    refunded: amount
  })
});

export const refundPolicy: ToolApprovalHandler = (request) => {
  const { invoiceId, amount } = request.arguments as { invoiceId: string; amount: number };
  const charges = INVOICES[invoiceId] ?? [];
  if (charges.filter((charge) => charge === amount).length > 1) { // (2)
    return { approved: true, reason: "A duplicate charge.", reviewerId: "refund-policy" };
  }
  const reason = "A manager reviews refunds that are not duplicates.";
  return { approved: false, reason, reviewerId: "refund-policy" };
};

// Step 3: three agents on three providers, one memory store and one spend ledger.
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // placeholder rates

export function createDesk(models = deskModels()) {
  const ids = [...new Set(Object.values(models))];
  const priceTable = Object.fromEntries(ids.map((id) => [id, PRICE]));
  const ledger = createSpendBudgetLedger({
    id: "support-desk",
    policy: { maxRunUsd: 0.05, priceTable } // (1)
  });
  const providers = ids.map((id) =>
    createSpendBudgetedModelProvider(createProviderFromModel(id), ledger) // (2)
  );
  const memory = new InMemoryMemoryStore();
  const app = createOmega({
    providers,
    memory, // (3)
    approveTool: refundPolicy,
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Front desk: hand every billing question to billing with omega_handoff.",
        model: models.triage,
        tools: [], // (4)
        handoffs: ["billing"]
      }),
      agent({
        id: "billing",
        name: "Billing",
        instructions:
          "Look the invoice up, refund a duplicate charge with issue_refund, and answer in two " +
          "sentences. Follow what memory says about the customer.",
        model: models.billing,
        tools: [lookupInvoice, issueRefund],
        memory: { enabled: true, scopes: ["user"] } // (5)
      }),
      agent({
        id: "notes",
        name: "Case notes",
        instructions: "Write a one-line case note for the next agent who talks to this customer.",
        model: models.notes,
        tools: [],
        memory: { enabled: true, scopes: ["user"] }
      })
    ]
  });
  return { app, memory, ledger };
}

// Step 4: run a conversation, then keep a note of it for the next one.
export async function main(question = "I was charged twice for invoice INV-7. Please refund it.") {
  const models = deskModels();
  const { app, memory, ledger } = createDesk(models);
  const remember = (content: string): Promise<MemoryRecord> => // (1)
    memory.put({ scope: "user", ownerId: "ada", content, tags: [], importance: 1 });
  await remember("Ada asked that any refund for an invoice goes back to her original card.");

  const answer = await app.run("triage", question, { maxHandoffs: 1, userId: "ada" }); // (2)
  const route = (answer.metadata?.handoffChain as (keyof typeof models)[] | undefined) ?? [];
  console.log(`route: ${route.map((id) => `${id} on ${models[id]}`).join(" -> ")}`);
  const recalled = answer.memoriesRecalled?.map((record) => record.content) ?? [];
  console.log(`  recalled: ${recalled.join(" | ")}`);
  for (const call of answer.toolResults) {
    const outcome = call.ok ? JSON.stringify(call.content) : `refused (${call.error})`;
    console.log(`  ${call.name}: ${outcome}`);
  }
  console.log(`  billing: ${answer.content}`);

  const note = await app.run("notes", `Customer: ${question}\nBilling: ${answer.content}`, {
    userId: "ada"
  });
  await remember(String(note.content));
  console.log(`note on ${models.notes}: ${note.content}`);
  console.log(`memory for ada: ${(await memory.list("user")).length} notes`);
  const spent = ledger.snapshot();
  console.log(`one ledger: ${spent.totalTokens} tokens, $${spent.usd.toFixed(6)} of $0.05`);
  return { answer, note, memory, spent };
}

if (process.argv[1] === import.meta.filename) await main();
