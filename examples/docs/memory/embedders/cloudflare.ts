import { createCloudflareEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { conceptVector } from "../embeddings/embeddings-stand-in.ts";
import { describeCall, standInFetch } from "./stand-in.ts";

export async function main(live = false) {
  const standIn = standInFetch((url, body) => ({ success: true, errors: [], result: { shape: [1, 768], data: (body.text as string[]).map((text) => conceptVector(text, 768)) } })); // (1)
  const embedder = createCloudflareEmbedder({
    apiToken: live ? (process.env.CLOUDFLARE_API_TOKEN ?? "placeholder-token") : "placeholder-token",
    accountId: live ? (process.env.CLOUDFLARE_ACCOUNT_ID ?? "placeholder-account") : "placeholder-account", // (2)
    ...(live ? {} : { fetch: standIn.fetch }) // (3)
  });
  const store = new InMemoryMemoryStore({ embedder });

  const acme = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Quarterly revenue was 2.3M USD, up 15%." });
  await store.put({ ...acme, content: "Customer churn dropped to 4.2% in Q3." });
  await store.put({ ...acme, content: "The office moves to a new floor in May." });

  const results = await store.search({
    text: "How is the business performing?",
    scopes: ["org"],
    orgId: "acme",
    retrieval: { mode: "hybrid" },
    limit: 2
  });
  console.log(embedder.id);
  for (const result of results) console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  for (const call of standIn.calls.slice(0, 2)) console.log(describeCall(call));
  return { embedderId: embedder.id, results, calls: standIn.calls };
}

if (process.argv[1] === import.meta.filename) await main(process.argv.includes("--live"));
