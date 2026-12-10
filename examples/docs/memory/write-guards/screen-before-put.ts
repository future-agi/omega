// A record store screens every put with the default write gate, and a detected secret pattern makes put throw. Screen
// the write first to handle a refusal as a value, and put the safe copy.
import {
  InMemoryMemoryStore,
  createMemoryScopeRef,
  createMemoryWriteGate,
  type MemoryStore
} from "@omega/memory";

const gate = createMemoryWriteGate();
const scope = createMemoryScopeRef({ id: "user-alice", scope: "user", userId: "alice" });

export async function rememberSafely(store: MemoryStore, text: string) {
  const screened = gate.screen({ scope, content: { text } }); // (1)
  if (screened.blocked) {
    return { stored: false, blockedBy: screened.blockedBy }; // (2)
  }
  const record = await store.put({
    scope: "user",
    ownerId: "alice",
    content: screened.content.text ?? "",
    tags: [],
    importance: 0.5,
    metadata: screened.guardMetadata // (3)
  });
  return { stored: true, content: record.content };
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const refused = await store
    .put({ scope: "user", ownerId: "alice", content: "Token AKIAIOSFODNN7EXAMPLE.", tags: [], importance: 1 })
    .catch((error: { code?: string }) => error.code); // (4)
  console.log(`put() refused: ${refused}`);

  const secret = await rememberSafely(store, "Her token is AKIAIOSFODNN7EXAMPLE.");
  const contact = await rememberSafely(store, "Her email is alice@example.com.");
  console.log(`screened secret: ${JSON.stringify(secret)}`);
  console.log(`screened contact: ${JSON.stringify(contact)}`);

  const asGiven = new InMemoryMemoryStore({ writeGate: false }); // (5)
  const raw = await asGiven.put({
    scope: "user", ownerId: "alice", content: "Token AKIAIOSFODNN7EXAMPLE.", tags: [], importance: 1
  });
  console.log(`writeGate: false stored: ${raw.content}`);
  return { refused, raw, secret, contact, records: await store.list() };
}

if (process.argv[1] === import.meta.filename) await main();
