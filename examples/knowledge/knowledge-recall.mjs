// RECALL from Omega's knowledge memory (built by build-knowledge-memory.mjs).
//
// Given a query (a task or an improvement goal), return a compact, RELEVANCE-GATED block of the most
// relevant documented knowledge to inject into an agent's context. Gated so an unrelated external task
// (whose vocabulary does not match our docs) gets NOTHING injected — knowledge is added only when it is
// actually about what we are building, so it sharpens rather than pollutes.

import { FileMemoryStore } from "../../packages/core/dist/index.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.OMEGA_REPO_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
const STORE_PATH = resolve(
  ROOT,
  process.env.OMEGA_KNOWLEDGE_STORE ?? ".omega/knowledge/knowledge-memory.json",
);

/**
 * @param {string} query
 * @param {{ limit?: number, minScore?: number, maxChars?: number }} [opts]
 * @returns {Promise<string>} a formatted knowledge block, or "" when nothing is relevant enough.
 */
export async function recallKnowledge(query, opts = {}) {
  // minScore lowered 6 -> 2 (RSI audit): the keyword scorer's threshold was too conservative and returned
  // 0 chars for many on-topic queries, starving the RSI codegen. 2 admits relevant docs without flooding.
  const { limit = 5, minScore = 2, maxChars = 2600 } = opts;
  if (!query || !String(query).trim()) return "";
  let store;
  try { store = new FileMemoryStore(STORE_PATH); } catch { return ""; }
  let results;
  try { results = await store.search({ text: String(query).slice(0, 4000), scopes: ["global"], limit }); } catch { return ""; }
  const hits = (results ?? []).filter((r) => typeof r.score === "number" && r.score >= minScore);
  if (hits.length === 0) return "";
  const per = Math.max(300, Math.floor(maxChars / hits.length));
  const parts = ["--- RELEVANT PROJECT KNOWLEDGE (recalled from Omega's memory of our docs) ---"];
  for (const r of hits) {
    const path = r.record.metadata?.path ?? r.record.id;
    parts.push(`\n[${path}]\n${String(r.record.content).slice(0, per)}`);
  }
  return parts.join("\n").slice(0, maxChars + 500);
}

// CLI calibration: node knowledge-recall.mjs "<query>"
if (import.meta.url === `file://${process.argv[1]}`) {
  const q = process.argv.slice(2).join(" ") || "improve the recursive self-improvement society and its role mandates";
  const block = await recallKnowledge(q, { minScore: 0, limit: 6 });
  console.log(`QUERY: ${q}\n`);
  console.log(block || "(nothing recalled)");
}
