// resolution, validFrom, now, note and chain: what each verdict writes, when the winning statement
// became true, and how successive decisions form one hash-linked receipt chain.
import { setTimeout as later } from "node:timers/promises";
import {
  InMemoryMemoryStore,
  MemoryReviewAuthorityError,
  buildMemoryContradictionQueue,
  resolveMemoryContradiction,
  type ContradictionResolution
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const org = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.9 };
  await store.put({ ...org, content: "Vendor invoices above 10,000 USD need a second approver." });
  await later(5);
  await store.put({ ...org, content: "Vendor invoices above 50,000 USD need a second approver." });
  const [brief] = buildMemoryContradictionQueue(await store.list());
  if (brief === undefined) throw new Error("expected one contradiction");

  const reviewer = { kind: "human", id: "dana@acme" } as const;
  const verdicts: ContradictionResolution[] = [
    "newer_supersedes_older",
    "older_stands_reject_newer",
    "both_valid_different_context",
    "both_wrong_reject_both",
    "escalate"
  ];
  const edges = verdicts.map((resolution) => {
    const [edge] = resolveMemoryContradiction({ brief, reviewer, resolution, authenticatedCaller: { id: reviewer.id } }).edges; // (1)
    const source = edge?.sourceId === brief.newer.recordId ? "newer" : "older";
    return `${resolution}: ${edge?.kind} ${source}`;
  });

  const first = resolveMemoryContradiction({
    brief,
    reviewer,
    resolution: "escalate",
    note: "Ask finance which threshold is current.", // (2)
    now: () => "2026-09-01T09:00:00.000Z",
  authenticatedCaller: { id: reviewer.id } });
  const second = resolveMemoryContradiction({
    brief,
    reviewer,
    resolution: "newer_supersedes_older",
    chain: [first.receipt], // (3)
  authenticatedCaller: { id: reviewer.id } });

  let agent = "allowed";
  try {
    const bot = { kind: "agent", id: "bot" } as const;
    resolveMemoryContradiction({ brief, reviewer: bot, resolution: "escalate", authenticatedCaller: { id: bot.id } });
  } catch (error) {
    if (!(error instanceof MemoryReviewAuthorityError)) throw error;
    agent = error.code;
  }
  return {
    edges,
    defaultValidFrom: second.edges[0]?.metadata.validFrom === brief.newer.recordedAt, // (4)
    firstDecidedAt: first.receipt.decidedAt,
    chained: second.receipt.prevHash === first.receipt.entryHash,
    secondId: second.receipt.id.endsWith("#1"),
    agent
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
