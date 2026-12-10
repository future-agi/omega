/**
 * Cookbook 34: portable memory and your own backend. You move a team's memory out of one store and
 * into a backend you wrote, and prove three things on the way: the export is exactly what the store
 * held (a sealed, offline-verifiable bundle), your backend ranks exactly like the reference store
 * (the conformance kit), and the memory still answers the same questions after the move (recall
 * probes). A held-out retrieval eval then tells you which retrieval legs the new backend needs, and
 * an agent answers from the new backend.
 *
 * Keyless by default: a scripted model plays the policy desk agent. With OMEGA_LIVE_VERTEX=1 (and
 * OMEGA_VERTEX_CREDS) it runs on Gemini through Vertex AI, capped at three model calls. Everything
 * else runs without a model.
 *
 *     node examples/cookbook/34-portable-memory-and-byo-backend/index.mjs
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createForgeEmbedder, runAgent, tool } from "@omega/core";
import {
  InMemoryMemoryStore,
  aggregate,
  aggregateByType,
  captureMemoryRecallProbes,
  exportPortableMemoryBundleFromStore,
  holdoutDataset,
  importPortableMemoryBundle,
  ingestCorpus,
  memoryStoreRanker,
  parsePortableMemoryBundle,
  runMemoryStoreConformance,
  runRetrieval,
  seedMemoryStoreExact,
  serializePortableMemoryBundle,
  verifyPortableMemoryRecall
} from "@omega/memory";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";

// 1. The memory to move, and the questions it must still answer afterwards.
export async function seedSource(store) {
  await store.put({ scope: "org", orgId: "acme", content: "Invoices above 50000 USD need two approvers.", tags: ["policy"], importance: 0.9 });
  await store.put({ scope: "org", orgId: "acme", content: "The quarter closes on the 3rd business day.", tags: ["policy"], importance: 0.7 });
  await store.put({ scope: "workspace", workspaceId: "finance", content: "Northwind invoices arrive on the 1st of each month.", tags: [], importance: 0.5 });
}
export const PROBE_QUERIES = [
  { text: "invoice approvers", scopes: ["org"], orgId: "acme" },
  { text: "Northwind invoices", scopes: ["workspace"], workspaceId: "finance" }
];

// 2. Export. The bundle hash-chains every record (and the store's operation log) and seals the lot.
//    Recall probes record what the source returned for each query, in order. Keep seal.bundleHash
//    somewhere the bundle cannot change it: the seal has no key, so it proves integrity, not origin.
export async function exportBundle(source) {
  const recallProbes = await captureMemoryRecallProbes(source, PROBE_QUERIES);
  const bundle = await exportPortableMemoryBundleFromStore(source, { exporterId: "ops@acme", recallProbes });
  return { text: serializePortableMemoryBundle(bundle), pinnedHash: bundle.seal.bundleHash, bundle };
}

// 3. Your backend. A MemoryStore is four methods: put, search, list, delete. This one persists every
//    write to a JSONL file (put your database here) and ranks with InMemoryMemoryStore, so recall
//    follows the reference law. restoreSnapshot lets the conformance kit seed exact records.
export class JsonlMemoryStore {
  #file;
  #index;

  constructor(file, legs = {}) {
    this.#file = file;
    this.#index = new InMemoryMemoryStore(legs);
  }

  static async open(file, legs = {}, orgId = undefined) {
    const store = new this(file, legs); // `this`, so a subclass opens as itself
    const rows = new Map();
    for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
      if (line === "") continue;
      const op = JSON.parse(line);
      if (op.put !== undefined) rows.set(op.put.id, op.put);
      else rows.delete(op.delete);
    }
    // Rebuild the index with the stored ids and timestamps intact (put would mint new ones); orgId is the organization reopening it.
    if (rows.size > 0) await store.#index.restoreSnapshot({ ...(await store.#index.exportSnapshot()), records: [...rows.values()] }, { allowFingerprintMismatch: true, ...(orgId === undefined ? {} : { orgId }) });
    return store;
  }

  async put(input, options) {
    const record = await this.#index.put(input, options);
    appendFileSync(this.#file, `${JSON.stringify({ put: record })}\n`);
    return record;
  }

  async delete(id, options) {
    const removed = await this.#index.delete(id, options);
    if (removed) appendFileSync(this.#file, `${JSON.stringify({ delete: id })}\n`);
    return removed;
  }

  search(query) {
    return this.#index.search(query);
  }

  list(scope, options) {
    return this.#index.list(scope, options);
  }

  async restoreSnapshot(bundle) {
    writeFileSync(this.#file, bundle.records.map((record) => `${JSON.stringify({ put: record })}\n`).join(""));
    return this.#index.restoreSnapshot(bundle);
  }
}

// A backend with a subtle bug: its search engine caps results at three. The kit must catch it.
export class TopThreeStore extends JsonlMemoryStore {
  async search(query) {
    return (await super.search(query)).slice(0, 3);
  }
}

// 4. Prove the backend. The kit seeds the same records into your store and into a reference
//    InMemoryMemoryStore, runs the same queries with every retrieval leg on, and demands byte-identical
//    results; it also checks that perturbed inputs change the output and that tenants cannot leak.
export async function proveBackend(dir, StoreClass = JsonlMemoryStore) {
  let opened = 0;
  return runMemoryStoreConformance(
    {
      name: StoreClass.name,
      legs: "options",
      create: async (legs, bundle) => {
        const store = await StoreClass.open(join(dir, `${StoreClass.name}-kit-${(opened += 1)}.jsonl`), legs);
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    },
    { embedder: createForgeEmbedder(), lexical: true, graph: true }
  );
}

// 5. Move. The pinned hash is checked first; parsing verifies the chain offline; import refuses an
//    unverified bundle outright; the recall probes are replayed against the destination.
export async function moveInto(text, destination, pinnedHash) {
  const { bundle, verification } = parsePortableMemoryBundle(text);
  if (bundle === undefined) return { verification, imported: 0, refused: true };
  if (bundle.seal.bundleHash !== pinnedHash) return { verification, imported: 0, refused: true, reason: "bundle hash does not match the pinned hash" };
  const result = await importPortableMemoryBundle(bundle, destination);
  return { ...result, recall: await verifyPortableMemoryRecall(bundle, destination) };
}

// 6. Measure retrieval on the new backend before you rely on it: the shipped held-out set, recall@5.
export async function measureRecall(dir, legs, retrieval = {}) {
  const dataset = holdoutDataset();
  const store = await JsonlMemoryStore.open(join(dir, `eval-${JSON.stringify({ legs, retrieval }).replace(/\W+/g, "-")}.jsonl`), legs);
  await ingestCorpus(store, dataset.corpus, { scope: "workspace", workspaceId: "eval", runId: "cookbook-34" });
  const ranker = memoryStoreRanker(store, { label: "jsonl", query: { scopes: ["workspace"], workspaceId: "eval", retrieval } });
  const outcome = await runRetrieval(ranker, dataset, { cutoffs: [5] });
  return {
    recallAt5: aggregate(outcome.results, "turn", 5, "recallAll").value,
    byType: Object.fromEntries(aggregateByType(outcome.results, "turn", 5, "recallAll").map(({ type, value }) => [type, value])),
    skipped: outcome.skipped.map((entry) => entry.questionId)
  };
}

// 7. The same agent, now on the new backend. Its one tool searches the org's policies.
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-policy-desk",
      turns: [
        { content: "", toolCalls: [{ id: "s1", name: "search_policies", arguments: { query: "invoice approvers" } }] },
        (request) => ({ content: `Policy: ${toolOutputs(request).at(-1).output.policies[0]}` })
      ]
    },
    maxCalls: 3
  });
}

export async function runPolicyDesk({ store, model = createModel() }) {
  const searchPolicies = tool({
    name: "search_policies",
    description: "Search Acme's company policies.",
    inputSchema: { query: "string" },
    execute: async ({ query }) => ({
      policies: (await store.search({ text: query, scopes: ["org"], orgId: "acme", limit: 3 })).map((hit) => hit.record.content)
    })
  });
  return runAgent(
    { name: "Policy desk", instructions: "Answer from Acme's policies. Call search_policies first, then answer in one sentence.", model: model.id, tools: [searchPolicies] },
    "How many approvers does a 60,000 USD invoice need?",
    { providers: [model], maxTurns: 1 }
  );
}

if (isMain(import.meta.url)) {
  const dir = tempDir("omega-cookbook-34-");
  const source = new InMemoryMemoryStore();
  await seedSource(source);
  const { text, pinnedHash, bundle } = await exportBundle(source);
  console.log(`exported ${bundle.manifest.recordCount} records, ${bundle.manifest.recallProbes.length} recall probes; pinned hash ${pinnedHash.slice(0, 12)}…`);

  const tampered = await moveInto(text.replace("50000 USD", "500000 USD"), await JsonlMemoryStore.open(join(dir, "rejected.jsonl")), pinnedHash);
  console.log(`tampered copy: refused=${tampered.refused}, imported ${tampered.imported}: ${tampered.verification.violations.map((v) => v.code).join(", ")}`);

  for (const StoreClass of [JsonlMemoryStore, TopThreeStore]) {
    const report = await proveBackend(dir, StoreClass);
    const reasons = report.reasons.length > 0 ? ` (${report.reasons.join("; ")})` : "";
    console.log(`conformance ${report.subject}: ${report.verdict}, canary fired: ${report.canaryFired}${reasons}`);
  }

  const destinationFile = join(dir, "acme-memory.jsonl");
  const moved = await moveInto(text, await JsonlMemoryStore.open(destinationFile, {}, "acme"), pinnedHash);
  const reopened = await verifyPortableMemoryRecall(bundle, await JsonlMemoryStore.open(destinationFile, {}, "acme"));
  const matched = moved.recall.probes.filter((probe) => probe.matched).length;
  console.log(`moved: imported ${moved.imported}; recall probes matched ${matched}/${moved.recall.probes.length}; after reopen ok=${reopened.ok}`);

  const keyword = await measureRecall(dir, {});
  const graphKeyword = await measureRecall(dir, { graph: true });
  const graphHybrid = await measureRecall(dir, { graph: true }, { mode: "hybrid" });
  console.log(`held-out recall@5: default ${keyword.recallAt5.toFixed(3)}, graph ${graphKeyword.recallAt5.toFixed(3)}, graph + hybrid ${graphHybrid.recallAt5.toFixed(3)}`);

  const run = await runPolicyDesk({ store: await JsonlMemoryStore.open(destinationFile, {}, "acme") });
  console.log("agent:", run.content);
  if (run.usage) console.log("usage:", JSON.stringify(run.usage));
}
