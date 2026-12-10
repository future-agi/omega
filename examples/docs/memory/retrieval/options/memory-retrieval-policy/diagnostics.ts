// `includeDiagnostics`: the score parts behind each result. Hybrid results always carry them.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.5,
    content: "Refund approval needs a manager." });
  const search = (includeDiagnostics: boolean) =>
    store.search({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "keyword", includeDiagnostics } // (1)
    });
  const [plain] = await search(false);
  const [diagnosed] = await search(true);
  console.log(`off: ${JSON.stringify(plain?.signals)}`);
  console.log(`on:  ${JSON.stringify(diagnosed?.signals)}`); // (2)
  return { plain, diagnosed };
}

if (process.argv[1] === import.meta.filename) await main();
