// The migration guides' "After the port" example: agents that work together on one job. A buyer
// agent prices an order with a tool. A check you wrote recomputes the total and rejects a wrong
// answer with its evidence; when the answer keeps failing, a model splits the order into lines and
// buyers price them in parallel. A purchaser places the order through an approval that allows only
// the verified total, memory keeps the order for a later session, and every model call on the team
// is charged to one spend ledger. Set OMEGA_LIVE_MODEL to a vendor:model id to run it for real.
import {
  agent,
  agentNodeSolver,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  InMemoryMemoryStore,
  llmNodeDecomposer,
  runAgent,
  runVerifiedTaskTree,
  tool,
  type NodeCertifier,
  type ToolApprovalHandler
} from "@omega/core";

export const PRICE_LIST: Record<string, number> = { widget: 12.5, gadget: 7.25, gizmo: 40 };
export const ORDER = "Kit K-9: 3 x widget, 4 x gadget, 1 x gizmo";
export const BUYER = "Price what you are asked with the quote tool. Answer with the total only.";
export const PURCHASER = "Place the order you are given with place_order. Answer from memory.";
export const SPLIT = "Split the order into one sub-step per line, written as '<qty> x <sku>'.";

const cents = (usd: number) => Math.round(usd * 100) / 100;
const lastUsd = (text: unknown) => {
  const amounts = [...String(text).matchAll(/\$?(\d+(?:\.\d+)?)/g)];
  return Number(amounts.at(-1)?.[1]);
};

// Two tools: a read-only price lookup, and an order that always needs approval.
const quote = tool({
  name: "quote",
  description: "Unit price in USD of one SKU from the price list.",
  inputSchema: { sku: "string" },
  annotations: { readOnly: true },
  execute: ({ sku }: { sku: string }) => ({ sku, unitUsd: PRICE_LIST[sku] ?? null })
});
const placeOrder = tool({
  name: "place_order",
  description: "Place the purchase order for a kit at a total in USD.",
  inputSchema: { kit: "string", totalUsd: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Orders spend money." } },
  execute: async ({ kit, totalUsd }: { kit: string; totalUsd: number }, context) => {
    const orderId = "PO-1";
    if (context.userId !== undefined) {
      await context.remember({
        scope: "user",
        ownerId: context.userId,
        kind: "semantic",
        content: `${kit} was ordered as ${orderId} for $${totalUsd.toFixed(2)}.`,
        tags: ["orders"],
        importance: 0.8
      });
    }
    return { orderId, kit, totalUsd };
  }
});

// The check: recompute the total from the price list. It never asks an agent.
export const certify: NodeCertifier = async (node) => {
  const lines = [...node.goal.matchAll(/(\d+) x (widget|gadget|gizmo)/g)];
  if (lines.length === 0) {
    return { verdict: "insufficient", evidence: "no priced lines", certificateKind: "execute" };
  }
  const sum = lines.reduce((total, [, qty, sku]) => total + Number(qty) * PRICE_LIST[sku!]!, 0);
  const expected = cents(sum);
  return {
    verdict: node.output === expected ? "pass" : "fail",
    evidence: `recomputed ${expected.toFixed(2)}; got ${String(node.output)}`,
    certificateKind: "execute"
  };
};

export async function main(
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini",
  capUsd = 0.25
) {
  // One ledger for every model call on the team. The rates are placeholders.
  const price = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
  const ledger = createSpendBudgetLedger({
    id: "kit-k9",
    policy: { maxRunUsd: capUsd, priceTable: { [model]: price } }
  });
  let calls = 0;
  ledger.subscribe((event) => {
    if (event.kind === "settled") calls += 1;
  });
  const provider = createSpendBudgetedModelProvider(createProviderFromModel(model), ledger);

  // The task tree: the buyer agent solves each node; a model splits a node that keeps failing.
  const buyer = agent({ name: "Buyer", instructions: BUYER, model, tools: [quote] });
  const tree = await runVerifiedTaskTree(ORDER, {
    solve: agentNodeSolver({
      agentOf: () => buyer,
      runAgentOptions: { providers: [provider] },
      deliverableFrom: (run) => lastUsd(run.content)
    }),
    certify,
    decompose: llmNodeDecomposer({ model: provider, instructions: SPLIT }),
    compose: (_parent, children) => cents(children.reduce((sum, c) => sum + Number(c.output), 0)),
    maxAttemptsPerNode: 2,
    maxDepth: 1
  });
  for (const node of tree.nodes) {
    const rejected = `${node.attempts} answers rejected, then split`;
    const split = node.childIds.length > 0 ? ` (${rejected})` : "";
    const usd = Number(node.output).toFixed(2);
    console.log(`${"  ".repeat(node.depth)}${node.goal}: ${node.status} $${usd}${split}`);
  }

  // The purchaser orders; finance approves only the total the tree verified.
  const finance: ToolApprovalHandler = (request) =>
    tree.verified && request.arguments.totalUsd === tree.root.output
      ? { approved: true, reviewerId: "finance" }
      : { approved: false, reason: "Only a verified total can be ordered.", reviewerId: "finance" };
  const purchaser = agent({
    name: "Purchaser",
    instructions: PURCHASER,
    model,
    tools: [placeOrder],
    memory: { enabled: true, scopes: ["user"] }
  });
  const memory = new InMemoryMemoryStore();
  const total = Number(tree.root.output).toFixed(2);
  const placed = await runAgent(purchaser, `Order ${ORDER} at the verified total of $${total}.`, {
    providers: [provider],
    approveTool: finance,
    memory,
    run: { userId: "ops-team", sessionId: "k9-order" }
  });
  const order = placed.toolResults.find((result) => result.name === "place_order");
  console.log(`place_order: ${order?.ok === true ? "approved by finance" : "refused by finance"}`);

  // A later session: the order comes back from memory.
  const later = await runAgent(purchaser, "What did we pay for kit K-9?", {
    providers: [provider],
    memory,
    run: { userId: "ops-team", sessionId: "k9-review" }
  });
  console.log(`later: ${String(later.content)}`);
  const spend = ledger.snapshot();
  const cap = capUsd.toFixed(2);
  console.log(`one ledger: ${calls} model calls, $${spend.usd.toFixed(5)} of $${cap}`);
  return { tree, placed, later, calls, spend, memory: await memory.list() };
}

if (process.argv[1] === import.meta.filename) await main();
