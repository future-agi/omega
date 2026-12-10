// `extractor`: replace the built-in entity extractor, for example to map a team's aliases to one
// entity so the graph links records that spell it differently.
import { InMemoryMemoryStore, type MemoryGraphExtractor } from "@omega/memory";

const ALIASES: Record<string, string> = {
  k8s: "kubernetes",
  kube: "kubernetes",
  kubernetes: "kubernetes"
};
const aliasExtractor: MemoryGraphExtractor = {
  id: "aliases-v1", // (1)
  extract(text) {
    const entities = [...text.toLowerCase().matchAll(/[a-z0-9]+/g)]
      .filter((match) => ALIASES[match[0]] !== undefined)
      .map((match) => ({
        kind: "proper" as const,
        name: match[0],
        normalizedName: ALIASES[match[0]]!, // (2)
        at: match.index ?? 0
      }));
    return { entities, relations: [] };
  }
};

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const extractor of [undefined, aliasExtractor]) {
    const graph = extractor === undefined ? true : { extractor };
    const store = new InMemoryMemoryStore({ graph });
    const notes = ["Kubernetes upgrades need a change ticket.", "Our kube nodes run on arm64."];
    for (const content of notes) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.5 });
    }
    const results = await store.search({
      text: "k8s upgrade window",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
    });
    const label = extractor === undefined ? "built-in extractor" : "aliases-v1";
    ranked[label] = results.map((result) => {
      return `${result.record.content}  via=${result.signals?.graphViaEntity ?? "-"}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ") || "(nothing)"}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
