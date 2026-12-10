// OperationalLessonInput: record what an agent learned from its own failures, apart from
// the policy a person taught.
import { InMemoryMemoryStore, recordOperationalLesson } from "@omega/memory";

const HOUR = 60 * 60 * 1000;

export async function main() {
  const store = new InMemoryMemoryStore();
  const start = Date.now();
  const lesson = {
    content: "AVOID: file_list on the workspace root; it failed with EMFILE.", // (1)
    tags: ["filesystem"],
    importance: 0.9, // (2)
    agentId: "agent-1", // (3)
    workspaceId: "acme",
    metadata: { toolName: "file_list" } // (4)
  };
  const outcomes = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = () => start + attempt * HOUR; // (5)
    outcomes.push(await recordOperationalLesson(store, { ...lesson, now }));
  }
  const brief = await recordOperationalLesson(store, {
    ...lesson,
    content: "AVOID: npm install without --prefer-offline.",
    now: () => start,
    ttlMs: HOUR // (6)
  });

  const last = outcomes[outcomes.length - 1]!;
  const days = (Date.parse(last.expiresAt) - (start + 2 * HOUR)) / (24 * HOUR);
  const briefHours = (Date.parse(brief.expiresAt) - start) / HOUR;
  const [first] = (await store.list()).filter((r) => r.content.includes("file_list"));
  const records = await store.list();
  console.log(`outcomes: ${outcomes.map((r) => r.outcome).join(", ")}; ` +
    `occurrences ${last.occurrences}`);
  console.log(`records: ${records.length}, scope ${first?.scope}, importance ${first?.importance}`);
  console.log(`tags: ${first?.tags.join(", ")}; toolName kept: ${first?.metadata?.toolName}`);
  console.log(`expiry: ${days} days after the last write; with ttlMs: ${briefHours} hour`);

  const query = { text: "file_list EMFILE", workspaceId: "acme", agentId: "agent-1" };
  const inWorkspace = await store.search({ ...query, scopes: ["workspace"] });
  const inAgent = await store.search({ ...query, scopes: ["agent"] });
  console.log(`workspace recall: ${inWorkspace.length}, agent recall: ${inAgent.length}`); // (7)
  return { outcomes, brief, briefHours, first, days, inWorkspace, inAgent };
}

if (process.argv[1] === import.meta.filename) await main();
