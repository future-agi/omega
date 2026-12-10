// scopes, minOverlap, skipSuperseded and maxBriefs: which records the queue compares, how similar
// two statements must be to count as one subject, and how many briefs one build returns.
import { InMemoryMemoryStore, buildMemoryContradictionQueue } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const at = { importance: 0.9, tags: [] };
  const org = { ...at, scope: "org", orgId: "acme" } as const;
  const ws = { ...at, scope: "workspace", workspaceId: "ops" } as const;
  await store.put({ ...org, content: "Vendor invoices above 10,000 USD need a second approver." });
  await store.put({ ...org, content: "Vendor invoices above 50,000 USD need a second approver." });
  await store.put({ ...ws, content: "The on-call rota changes every Monday at 09:00." });
  await store.put({ ...ws, content: "The on-call rota changes every Friday at 09:00." });
  await store.put({
    ...ws,
    content: "The on-call rota changes every Sunday at 09:00.",
    metadata: { supersededBy: "rota-v3" } // (1)
  });
  const records = await store.list();

  const count = (options = {}) => buildMemoryContradictionQueue(records, options).length;
  return {
    everything: count(), // (2)
    orgOnly: count({ scopes: ["org"] }),
    strict: count({ minOverlap: 0.9 }), // (3)
    withSuperseded: count({ skipSuperseded: false }),
    firstOnly: count({ maxBriefs: 1 })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
