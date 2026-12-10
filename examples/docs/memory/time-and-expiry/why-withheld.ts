import {
  InMemoryMemoryStore,
  createBitemporalEnvelope,
  followSupersessionChain,
  partitionMemoryRecordsByTemporalVisibility,
  planSupersession
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (content: string) =>
    store.put({ scope: "global", content, tags: ["finance"], importance: 0.9 });
  const fifth = await put("Expense reports are due on the 5th.");
  const tenth = await put("Expense reports are due on the 10th.");
  const note = await put("Expense reports go to the finance mailbox."); // (1)

  const plan = planSupersession(
    { id: fifth.id, authority: "human",
      envelope: createBitemporalEnvelope({ validFrom: "2025-01-01", recordedAt: "2025-01-01" }) },
    { id: tenth.id, authority: "human",
      envelope: createBitemporalEnvelope({ validFrom: "2026-01-01", recordedAt: "2025-12-15" }) }
  );
  await store.applyTemporalEnvelope(fifth.id, plan.heldEnvelope);
  await store.applyTemporalEnvelope(tenth.id, plan.incomingEnvelope);

  const asOf = { validTime: "2025-06-01" };
  const hits = await store.search({ text: "expense reports", scopes: ["global"], asOf });
  for (const hit of hits) {
    console.log(`in view: ${hit.record.content} (${hit.temporal?.reason})`); // (2)
  }
  const { withheld } = partitionMemoryRecordsByTemporalVisibility(await store.list(), asOf);
  for (const { record, visibility } of withheld) {
    console.log(`withheld: ${record.content} (${visibility.reason})`); // (3)
  }
  const { currentId, chain } = followSupersessionChain(await store.list(), fifth.id); // (4)
  console.log(`chain: ${chain.length} facts, ends at the 10th: ${currentId === tenth.id}`);
  const ids = { fifth: fifth.id, tenth: tenth.id, note: note.id };
  return { hits, withheld, chain, currentId, ids };
}

if (process.argv[1] === import.meta.filename) await main();
