/**
 * The harness refuses to report a number its own bookkeeping could have produced: a record that
 * carries a harness tag on a scoring surface fails `assertNoHarnessTags`.
 */
import { InMemoryMemoryStore } from "@omega/memory";
import { assertNoHarnessTags, ingestCorpus } from "@omega/memory/eval";

export async function main() {
  const store = new InMemoryMemoryStore();
  await ingestCorpus(store, [{ id: "t1", sessionId: "s1", text: "Deploys need the smoke test." }], {
    scope: "workspace",
    workspaceId: "eval",
    runId: "r1"
  });
  assertNoHarnessTags(await store.list()); // (1)

  await store.put({ // (2)
    scope: "workspace",
    workspaceId: "eval",
    content: "Deploys need the smoke test.",
    tags: ["eval-item:t1"],
    importance: 0.5
  });
  try {
    assertNoHarnessTags(await store.list());
    return { refused: false, message: "" };
  } catch (error) {
    const message = (error as Error).message;
    console.log(message.slice(0, message.indexOf(",")));
    return { refused: true, message };
  }
}

if (process.argv[1] === import.meta.filename) await main();
