// Concept "Multi-agent patterns": agents that work together on one refund ticket. One investigator
// agent, written once, first works the ticket alone. Its answer cannot be checked, so a verified
// task tree splits the ticket and runs the same agent on each part in parallel; a check that reads
// the billing ledger accepts or rejects every part, and the rejected one is retried with the
// check's evidence. A refunds agent then reads the verified finding from memory and pays it through
// a tool that needs approval. Every model call of the team spends from one budget.
import {
  InMemoryMemoryStore,
  agent,
  agentNodeSolver,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent,
  runVerifiedTaskTree,
  tool,
  type ChildComposer,
  type JsonValue,
  type NodeCertifier,
  type NodeDecomposer,
  type RunOutput,
  type TaskNode,
  type ToolApprovalHandler
} from "@omega/core";

// The billing system the tools read and the check recomputes from: a stand-in for your database.
export const CHARGES = [
  { id: "ch_1", order: "A-1001", usd: 42 },
  { id: "ch_2", order: "A-1001", usd: 42 },
  { id: "ch_3", order: "A-1002", usd: 18 }
];
export const ORDERS: Record<string, { usd: number; parcels: number }> = {
  "A-1001": { usd: 42, parcels: 1 },
  "A-1002": { usd: 18, parcels: 1 }
};

export const TICKET = "Ticket T-42: Ada says order A-1001 was charged twice. What do we refund?";
export const CHARGES_GOAL = 'List every captured charge of A-1001 as {"charges":[{"id","usd"}]}';
export const ORDER_GOAL = 'Find the total and shipped parcels of order A-1001 as {"usd","parcels"}';

export const listCharges = tool({
  name: "list_charges",
  description: "Captured card charges of an order, one page at a time, starting at page 1.",
  inputSchema: { order: "string", page: "number" },
  annotations: { readOnly: true },
  execute: ({ order, page }: { order: string; page: number }) => {
    const all = CHARGES.filter((charge) => charge.order === order);
    return { charges: all.slice(page - 1, page), next_page: page < all.length ? page + 1 : null };
  }
});

export const getOrder = tool({
  name: "get_order",
  description: "An order's total in USD and how many parcels shipped.",
  inputSchema: { order: "string" },
  annotations: { readOnly: true },
  execute: ({ order }: { order: string }) => ORDERS[order] ?? { error: `no order ${order}` }
});

type Answer = {
  charges?: ({ id: string; usd: number } | string)[];
  usd?: number;
  parcels?: number;
  refund_usd?: number;
  refund_charge?: string;
};

/** A node's answer: the agent's JSON line, or the object `refundFrom` composed. */
export function answerOf(node: TaskNode): Answer {
  const output = node.output as { text?: unknown } | undefined;
  if (typeof output?.text !== "string") return (output ?? {}) as Answer;
  try {
    return JSON.parse(output.text) as Answer;
  } catch {
    return {};
  }
}

const captured = (order: string) => CHARGES.filter((charge) => charge.order === order);
const idsOf = (charges: Answer["charges"] = []) =>
  charges.map((charge) => (typeof charge === "string" ? charge : charge.id)).sort().join(",");
const verdict = (ok: boolean, problem: string) => ({
  verdict: ok ? ("pass" as const) : ("fail" as const),
  evidence: ok ? "recomputed from the ledger: matches" : problem,
  certificateKind: "execute" as const
});

// The check: recompute each answer from the ledger. It says what is wrong, never the answer.
export const checkAgainstLedger: NodeCertifier = async (node) => {
  const answer = answerOf(node);
  const charges = captured("A-1001");
  const order = ORDERS["A-1001"]!;
  if (node.goal === CHARGES_GOAL) {
    const got = answer.charges ?? [];
    return verdict(
      idsOf(got) === idsOf(charges),
      `the ledger has ${charges.length} captured charges for A-1001; the answer lists ${got.length}`
    );
  }
  if (node.goal === ORDER_GOAL) {
    return verdict(
      answer.usd === order.usd && answer.parcels === order.parcels,
      "the order total or the parcel count differs from the ledger"
    );
  }
  if (!Array.isArray(answer.charges)) {
    return {
      verdict: "insufficient",
      evidence: "the answer names no charges, so the ledger cannot check it",
      certificateKind: "execute"
    };
  }
  const refund = charges.reduce((sum, charge) => sum + charge.usd, 0) - order.usd;
  return verdict(
    answer.refund_usd === refund && answer.refund_charge === charges.at(-1)?.id,
    "the refund does not match the captured charges and the order total"
  );
};

export const splitTicket: NodeDecomposer = async () => ({
  subgoals: [{ goal: CHARGES_GOAL }, { goal: ORDER_GOAL }]
});

export const refundFrom: ChildComposer = (_ticket, [charges, order]) => {
  const paid = (answerOf(charges!).charges ?? []) as { id: string; usd: number }[];
  const total = answerOf(order!).usd ?? 0;
  return {
    charges: paid.map((charge) => charge.id),
    refund_usd: paid.reduce((sum, charge) => sum + charge.usd, 0) - total,
    refund_charge: paid.at(-1)?.id ?? null
  } satisfies JsonValue;
};

const PLACEHOLDER_PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
type Finding = { charges: string[]; refund_usd: number; refund_charge: string };

export async function main(model = "openai:gpt-4o-mini", maxRunUsd = 0.5) {
  const ledger = createSpendBudgetLedger({ // (1)
    id: "ticket-T-42",
    policy: { maxRunUsd, priceTable: { [model]: PLACEHOLDER_PRICE } }
  });
  const provider = createSpendBudgetedModelProvider(createProviderFromModel(model), ledger);
  let calls = 0;
  ledger.subscribe((event) => void (event.kind === "settled" && (calls += 1)));

  const investigator = agent({ // (2)
    id: "investigator",
    name: "Billing investigator",
    instructions: "Answer from the billing tools only. Reply with one line of JSON.",
    model,
    tools: [listCharges, getOrder]
  });

  const rejected: { node: string; why: string }[] = [];
  const events: string[] = [];
  const tree = await runVerifiedTaskTree(TICKET, { // (3)
    solve: agentNodeSolver({
      agentOf: () => investigator,
      runAgentOptions: { providers: [provider] }
    }),
    certify: async (node) => {
      const certificate = await checkAgainstLedger(node); // (4)
      const { verdict, evidence } = certificate;
      if (verdict !== "pass") rejected.push({ node: node.id, why: `${verdict}: ${evidence}` });
      return certificate;
    },
    decompose: splitTicket,
    compose: refundFrom,
    maxDepth: 1,
    onEvent: (event) => events.push(`${event.kind}: ${event.detail ?? ""}`)
  });
  if (!tree.verified) throw new Error(`ticket not verified: ${tree.root.evidence}`);
  const finding = tree.root.output as Finding;

  const memory = new InMemoryMemoryStore(); // (5)
  await memory.put({
    scope: "user",
    ownerId: "ada",
    kind: "semantic",
    content: `Verified for ticket T-42: order A-1001 has charges ${finding.charges.join(", ")}. ` +
      `Refund ${finding.refund_usd} USD on ${finding.refund_charge}.`,
    tags: ["billing", "T-42"],
    importance: 0.9
  });

  const refunds: { charge: string; usd: number }[] = [];
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an amount of a captured charge to the customer's card.",
    inputSchema: { charge: "string", usd: "number" },
    annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } },
    execute: ({ charge, usd }: { charge: string; usd: number }) => {
      refunds.push({ charge, usd });
      return { refunded: true, charge, usd };
    }
  });
  const refundPolicy: ToolApprovalHandler = ({ arguments: args }) => { // (6)
    const verified = args.charge === finding.refund_charge && args.usd === finding.refund_usd;
    const reason = verified ? "the verified refund" : "Only the verified refund may be paid.";
    return { approved: verified, reason, reviewerId: "refund-policy" };
  };
  const refunder = agent({
    id: "refunds",
    name: "Refunds",
    instructions: "Pay what the verified finding in memory says with issue_refund. " +
      "Then tell the customer in one sentence.",
    model,
    tools: [issueRefund],
    memory: { enabled: true, scopes: ["user"] }
  });
  const reply = await runAgent(refunder, "Resolve ticket T-42 for Ada.", {
    providers: [provider],
    memory,
    approveTool: refundPolicy,
    run: { userId: "ada" }
  });

  const spent = ledger.snapshot();
  report(tree.nodes, rejected, events, reply);
  console.log(`answer:        ${String(reply.content)}`);
  console.log(`budget:        ${calls} model calls on one ledger, ${spent.totalTokens} tokens, ` +
    `$${spent.usd.toFixed(6)} of $${maxRunUsd}`);
  return { tree, rejected, finding, reply, refunds, spent, calls, memory };
}

/** Prints what the team did in node order: the two parts run at the same time. */
function report(
  nodes: readonly TaskNode[],
  rejected: readonly { node: string; why: string }[],
  events: readonly string[],
  reply: RunOutput
) {
  const [ticket, ...parts] = nodes;
  const why = (node: TaskNode) => rejected.filter((entry) => entry.node === node.id);
  for (const entry of why(ticket!)) console.log(`ticket alone:  ${entry.why}`);
  const dispatch = events.find((event) => event.startsWith("dispatch:")) ?? "";
  const [, children, width] = /children=(\d+) concurrency=(\d+)/.exec(dispatch) ?? [];
  console.log(`split:         ${children} parts, run ${width} at a time by the same investigator`);
  for (const part of parts) {
    const name = `part ${part.goal === CHARGES_GOAL ? "charges" : "order"}:`.padEnd(14);
    for (const entry of why(part)) console.log(`${name} ${entry.why}`);
    console.log(`${name} ${part.status} on attempt ${part.attempts}`);
  }
  const { refund_usd: usd, refund_charge: charge } = ticket!.output as Record<string, unknown>;
  console.log(`ticket:        ${ticket!.status} by composition: refund ${usd} USD on ${charge}`);
  const recalled = reply.memoriesRecalled?.length ?? 0;
  console.log(`memory:        the refunds agent recalled ${recalled} verified finding`);
  for (const call of reply.toolResults) {
    const outcome = call.ok ? `paid ${JSON.stringify(call.content)}` : `refused: ${call.error}`;
    console.log(`approval:      ${call.name} ${outcome}`);
  }
}

if (process.argv[1] === import.meta.filename) await main(process.env.OMEGA_LIVE_MODEL);
