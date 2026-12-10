// VerifiableDeleteOptions.redactAuditContent: whether the erased content leaves the operation log.
import { InMemoryMemoryStore, verifiablyDeleteMemory, type MemoryStore } from "@omega/memory";

const EMAIL = "alice.backup@example.org";

async function eraseFrom(store: MemoryStore, redactAuditContent?: boolean) {
  const record = await store.put({
    scope: "user", ownerId: "alice", content: `Backup email: ${EMAIL}.`, tags: [], importance: 0.5
  });
  return verifiablyDeleteMemory(store, record.id, {
    ...(redactAuditContent !== undefined ? { redactAuditContent } : {})
  });
}

export async function main() {
  // The example erases an e-mail address, so its stores keep personal data as written instead of masking it.
  const redacting = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
  const scrubbed = await eraseFrom(redacting); // (1)

  const declining = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
  const kept = await eraseFrom(declining, false); // (2)

  const inner = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
  const noRedaction: MemoryStore = { // (3)
    put: (record, opts) => inner.put(record, opts),
    search: (query) => inner.search(query),
    list: (scope) => inner.list(scope),
    delete: (id, opts) => inner.delete(id, opts)
  };
  const unable = await eraseFrom(noRedaction);

  const results = [
    ["default", scrubbed, redacting],
    ["redactAuditContent: false", kept, declining],
    ["store without redaction", unable, inner]
  ] as const;
  const logs: Record<string, boolean> = {};
  for (const [label, receipt, store] of results) {
    const stillLogged = JSON.stringify(await store.listOperations()).includes(EMAIL);
    logs[label] = stillLogged;
    console.log(
      `${label}: verified ${receipt.verified}, scrubbed ${receipt.auditEntriesRedacted}, ` +
        `residual ${receipt.auditContentResidual}, email in the operation log ${stillLogged}`
    );
  }
  return { scrubbed, kept, unable, logs };
}

if (process.argv[1] === import.meta.filename) await main();
