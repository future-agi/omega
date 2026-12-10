// OperationalLessonSweepOptions: move lessons written before recordOperationalLesson existed
// into the shape it writes today.
import {
  InMemoryMemoryStore,
  planOperationalLessonSweep,
  sweepLegacyOperationalLessons
} from "@omega/memory";

const failure = (toolCallId: string) => ({ // what the tool-failure distiller stamps
  protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false,
  toolName: "file_read", toolCallId
});

export async function main() {
  const store = new InMemoryMemoryStore();
  const legacy = (content: string, toolCallId: string) => store.put({
    scope: "workspace", workspaceId: "acme", content, tags: [], importance: 0.9,
    metadata: failure(toolCallId) // (1)
  });
  await legacy("AVOID: file_read on /proc; it failed with EACCES.", "call-1");
  await legacy("AVOID: file_read on /proc; it failed with EACCES.", "call-2");
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9,
    content: "AVOID: pasting customer data into tickets." }); // (2)
  await store.put({ scope: "workspace", workspaceId: "acme", tags: ["user-fact"], importance: 0.9,
    content: "Refunds need a receipt." });

  const plan = await planOperationalLessonSweep(store); // (3)
  console.log(`plan: ${plan.candidates.length} to migrate, ${plan.ambiguous.length} ambiguous, ` +
    `${plan.protectedHuman} written by a person, of ${plan.inspected}`);
  console.log(`reasons: ${plan.candidates[0]?.reasons.slice(1).join("; ")}`);

  const result = await sweepLegacyOperationalLessons(store, {
    fallbackAgentId: "support-agent", // (4)
    now: () => Date.parse("2026-09-25T00:00:00.000Z") // (5)
  });
  const [lesson] = await store.list("agent");
  console.log(`migrated ${result.migrated} into ${result.distinctAfter} lesson(s), ` +
    `${result.failures.length} failure(s)`);
  console.log(`now: scope ${lesson?.scope}, agent ${lesson?.agentId}, ` +
    `importance ${lesson?.importance}, expires ${lesson?.metadata?.expiresAt}`);
  const again = await planOperationalLessonSweep(store);
  console.log(`second plan: ${again.candidates.length} to migrate, ` +
    `${again.alreadyMigrated} already migrated`);
  return { plan, result, lesson, again, records: await store.list() };
}

if (process.argv[1] === import.meta.filename) await main();
