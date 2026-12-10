// A small search index over docs/*.txt. The embedder is a stand-in: each text becomes a vector of word
// counts kept as a bag of stemmed words, and pages are ranked by cosine similarity. It is deterministic and
// needs no service; swap `embed` for an Omega embedder to search by meaning for real.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const MIN_SCORE = 0.15;
const STOP = new Set(["the", "a", "an", "to", "of", "and", "or", "is", "are", "do", "i", "you", "my", "for", "in", "on", "how", "what", "can", "need", "does", "it", "by", "up", "your", "with", "be", "at", "from"]);

/** A text as word counts: lower case, plural endings cut, stop words dropped. */
export function embed(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (STOP.has(word)) continue;
    const stem = word.replace(/s$/, "");
    counts.set(stem, (counts.get(stem) ?? 0) + 1);
  }
  return counts;
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  for (const [word, count] of a) dot += count * (b.get(word) ?? 0);
  const norm = (m: Map<string, number>) => Math.sqrt([...m.values()].reduce((sum, value) => sum + value * value, 0));
  return dot === 0 ? 0 : dot / (norm(a) * norm(b));
}

export interface Page { readonly id: string; readonly text: string; readonly vector: Map<string, number> }

/** Read every page of `dir` into an index. */
export function buildIndex(dir = path.join(import.meta.dirname, "docs")): Page[] {
  return readdirSync(dir).filter((name) => name.endsWith(".txt")).sort().map((name) => {
    const text = readFileSync(path.join(dir, name), "utf8").trim();
    return { id: name.slice(0, -4), text, vector: embed(text) };
  });
}

/** The pages most like `query`, best first, with scores; pages under MIN_SCORE are dropped. */
export function search(index: Page[], query: string, limit = 2) {
  const q = embed(query);
  return index
    .map((page) => ({ id: page.id, score: Number(cosine(q, page.vector).toFixed(2)), text: page.text }))
    .filter((hit) => hit.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** Take a page down: it is no longer searchable. */
export function takeDown(index: Page[], id: string): boolean {
  const at = index.findIndex((page) => page.id === id);
  if (at >= 0) index.splice(at, 1);
  return at >= 0;
}
