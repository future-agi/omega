// The operation log: what a plain delete, redactContent and redactMemoryOperations leave behind.
import { InMemoryMemoryStore } from "@omega/memory";

const PHONE = "+351 912 345 678";

async function contentStillLogged(store: InMemoryMemoryStore) {
  const operations = await store.listOperations();
  return operations.filter((op) => JSON.stringify(op).includes(PHONE)).map((op) => op.kind);
}

export async function main() {
  const results: Record<string, string[]> = {};
  for (const variant of ["plain delete", "redactContent: true", "then redactMemoryOperations"]) {
    const store = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
    const record = await store.put({
      scope: "user", ownerId: "alice", content: `Phone: ${PHONE}.`, tags: [], importance: 0.5
    });
    if (variant === "plain delete") {
      await store.delete(record.id); // (1)
    } else {
      await store.delete(record.id, { redactContent: true }); // (2)
    }
    if (variant === "then redactMemoryOperations") {
      await store.redactMemoryOperations(record.id); // (3)
    }
    results[variant] = await contentStillLogged(store);
    console.log(`${variant}: content in [${results[variant]!.join(", ")}]`);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
