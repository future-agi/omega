// Persistent mind, the ranking backends: a durable SQLite activation store that survives a reopen,
// a layered memory whose scopes an agent reads only when its society or tenant matches, and a
// lifecycle that consolidates episodes into a summary and can undo it.
import { join } from "node:path";
import {
  MemoryLifecycle,
  SqliteBrainMemoryBackend,
  createLayeredMemory,
  type CollectiveEvidenceGate
} from "@omega/core";

let clock = Date.parse("2026-09-27T09:00:00.000Z");
const now = () => clock;

export async function durable(dir: string) {
  const file = join(dir, "brain.sqlite");
  const brain = await SqliteBrainMemoryBackend.open(file, { now }); // (1)
  const refunds = "Refunds over 500 dollars need a manager.";
  await brain.store({ content: refunds, tags: ["refunds"], importance: 0.9 });
  await brain.store({ content: "Parcels ship in 2 business days.", tags: ["shipping"] });
  const [first] = await brain.retrieve("refunds manager", 3);
  await brain.reinforce(first!.id); // (2)
  brain.close();

  clock += 60 * 60 * 1000;
  const reopened = await SqliteBrainMemoryBackend.open(file, { now }); // (3)
  const hits = await reopened.retrieve("refunds manager", 3);
  const stats = await reopened.stats();
  reopened.close();
  console.log(`after reopen: ${stats.count} memories, ${stats.totalReinforcements} recorded uses`);
  const terms = Object.keys(hits[0]?.breakdown ?? {}).join(", ");
  console.log(`top hit: ${hits[0]?.content} (terms: ${terms})`);
  return { hits, stats };
}

export async function layered() {
  const gate: CollectiveEvidenceGate = (lesson) => ({ // (1)
    endorse: !/\d{4}/.test(lesson.claim),
    reason: "names an account number"
  });
  const memory = createLayeredMemory({
    scopes: {
      private: { read: true, write: true },
      society: { read: true, write: true },
      shared: { read: true, write: false }
    },
    societyId: "support",
    tenantId: "acme"
  }, { promotionGate: gate, backend: { now } });
  const bot = { agentId: "support-bot", societyId: "support", tenantId: "acme" };
  const outsider = { agentId: "billing-bot", societyId: "billing", tenantId: "acme" };
  const tip = await memory.write({ content: "Reset links expire after 15 minutes." }, bot);
  const account = await memory.write({ content: "Account 4417 is on a payment plan." }, bot);

  const denied = await memory.promote(account.id, "private", "society", bot); // (2)
  const shared = await memory.promote(tip.id, "private", "society", bot);
  const insider = await memory.retrieve("reset links", bot);
  const other = await memory.retrieve("reset links", outsider);
  console.log(`promote account note: ${denied.promoted} (${denied.reason})`);
  console.log(`promote reset tip: ${shared.promoted}`);
  const show = (hits: typeof insider) => hits // sorted: equal scores tie on random ids
    .map((h) => `${h.sourceScope} "${h.content.split(" ").slice(0, 2).join(" ")}"`)
    .sort()
    .join(", ");
  console.log(`support-bot reads: ${show(insider)}`);
  console.log(`billing-bot reads: ${show(other) || "nothing"}`);
  await memory.rollback(shared.rollbackRef!.id); // (3)
  const after = await memory.retrieve("reset links", bot);
  console.log(`after rollback: ${show(after)}`);
  return { denied, shared, insider, other, after };
}

export async function lifecycle() {
  const life = new MemoryLifecycle({ backend: { now }, now }); // (1)
  for (const day of ["Monday", "Tuesday", "Wednesday"]) {
    const content = `${day}: the knowledge base timed out on order questions.`;
    await life.write({ content, tags: ["kb", "timeout"] });
  }
  const recall = await life.activate("knowledge base timeout", 2);
  const sleep = await life.consolidate({ enact: true }); // (2)
  const tiers = (await life.stats()).tiers;
  const { promotedSemanticIds: written, demotedEpisodicIds: retired } = sleep;
  console.log(`recall reinforced ${recall.reinforcedIds.length}; consolidation wrote ` +
    `${written.length} summary, retired ${retired.length} episodes`);
  console.log(`tiers now: ${JSON.stringify(tiers)}`);
  await life.rollback(sleep.snapshotId!);
  console.log(`after rollback: ${JSON.stringify((await life.stats()).tiers)}`);
  return { recall, sleep };
}

export async function main(dir: string) {
  return { durable: await durable(dir), layered: await layered(), lifecycle: await lifecycle() };
}

if (process.argv[1] === import.meta.filename) {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  await main(mkdtempSync(join(tmpdir(), "brain-")));
}
