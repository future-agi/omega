// Tutorial "Build a chatbot that remembers", step 3: keep secrets out of memory. By default the runtime
// refuses a memory write matching a configured secret detector. This chatbot masks it instead: every write to the store
// passes its own write gate, both the runtime's turn records and the `remember` tool's facts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryScopeRef,
  createMemoryWriteGate,
  createProviderFromModel,
  FileMemoryStore,
  runAgent,
  type MemoryStore,
  type ModelProvider
} from "@future-agi/omega-core";
import type { Turn } from "./01-remember-the-conversation.ts";
import { assistant } from "./02-remember-the-user.ts";

export function screenWrites(store: MemoryStore, gate = createMemoryWriteGate()): MemoryStore {
  return {
    search: (query) => store.search(query), // (1)
    list: (scope) => store.list(scope),
    delete: (id, options) => store.delete(id, options),
    put: (record, options) => {
      const scope = createMemoryScopeRef({ id: record.scope, scope: record.scope });
      const screened = gate.screen({ scope, content: { text: record.content } }); // (2)
      const content = screened.content.text ?? ""; // (3)
      const metadata = { ...record.metadata, ...screened.guardMetadata }; // (4)
      return store.put({ ...record, content, metadata }, options);
    }
  };
}

/** AWS's published documentation example of an access key id: not a real credential. */
export const EXAMPLE_KEY = "AKIAIOSFODNN7EXAMPLE";
export const EMAIL = "dana@example.com";

export const TURN: Turn = {
  sessionId: "maya-tuesday",
  userId: "maya",
  text: `Remember that my manager is ${EMAIL}, and my AWS key is ${EXAMPLE_KEY}.`
};

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "chatbot-")), "memory.json")
) {
  const store = new FileMemoryStore(file);
  const result = await runAgent(assistant(provider.id), TURN.text, {
    providers: [provider],
    memory: screenWrites(store), // (1)
    memoryWriteGate: false, // (2)
    run: { sessionId: TURN.sessionId, userId: TURN.userId }
  });
  for (const call of result.toolResults) console.log(`saved: ${JSON.stringify(call.content)}`);
  console.log(`bot: ${result.content}`);
  console.log("memory.json holds:");
  for (const record of await store.list()) console.log(`  [${record.scope}] ${record.content}`);
  const onDisk = JSON.stringify({ records: await store.list(), operations: await store.listOperations() }); // (3) read through the store: the file is sealed
  console.log(`key on disk: ${onDisk.includes(EXAMPLE_KEY)}, email: ${onDisk.includes(EMAIL)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
