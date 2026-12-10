// BUILD OMEGA'S KNOWLEDGE MEMORY from all our docs/documentation.
//
// The owner's point: the society/agent must KNOW what we are building (our docs), not just a short
// charter, or it stays short-sighted. This ingests every doc into Omega's OWN memory system
// (FileMemoryStore — we dogfood the framework's memory), so agents can RECALL the relevant documented
// knowledge per task/goal. One condensed semantic record per doc (title + outline + lead excerpt +
// source path); the full doc stays on disk and the record points to it.
//
// Run: node examples/knowledge/build-knowledge-memory.mjs
// Output: .omega/knowledge/knowledge-memory.json by default (generated local state)

import { FileMemoryStore, MemoryWriteBlockedError } from "../../packages/core/dist/index.js";
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.OMEGA_REPO_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
const STORE_PATH = resolve(
  ROOT,
  process.env.OMEGA_KNOWLEDGE_STORE ?? ".omega/knowledge/knowledge-memory.json",
);
const EXCERPT_CHARS = 900;

// Walk for *.md under docs/, plus the top-level guides that describe what we are building.
function walk(dir, acc) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else if (name.endsWith(".md")) acc.push(p);
  }
  return acc;
}

const files = [];
walk(`${ROOT}/docs`, files);
for (const extra of ["CLAUDE.md", "README.md", "AGENTS.md"]) {
  const p = `${ROOT}/${extra}`;
  if (existsSync(p)) files.push(p);
}

function distill(path, text) {
  const rel = relative(ROOT, path);
  const lines = text.split("\n");
  const h1 = lines.find((l) => /^#\s+/.test(l));
  const title = (h1 ? h1.replace(/^#\s+/, "") : rel.split(sep).pop().replace(/\.md$/, "")).trim();
  const headings = lines.filter((l) => /^#{2,3}\s+/.test(l)).map((l) => l.replace(/^#{2,3}\s+/, "").trim()).slice(0, 24);
  // lead prose = first non-heading, non-empty lines until ~EXCERPT_CHARS
  const prose = lines.filter((l) => l.trim() && !/^#{1,6}\s/.test(l) && !/^[-*|>`]/.test(l.trim())).join(" ");
  const excerpt = prose.slice(0, EXCERPT_CHARS);
  const program = rel.startsWith(`docs${sep}programs${sep}`) ? rel.split(sep)[2] : rel.split(sep)[1] ?? "root";
  return { rel, title, headings, excerpt, program };
}

mkdirSync(dirname(STORE_PATH), { recursive: true });
const store = new FileMemoryStore(STORE_PATH);
if (existsSync(STORE_PATH)) rmSync(STORE_PATH); // rebuild clean

let n = 0;
const skipped = [];
for (const f of files) {
  let text;
  try { text = readFileSync(f, "utf8"); } catch { continue; }
  if (!text.trim()) continue;
  const d = distill(f, text);
  const content = [
    `# ${d.title}`,
    `Source: ${d.rel}`,
    d.headings.length ? `Outline: ${d.headings.join(" · ")}` : "",
    "",
    d.excerpt
  ].filter(Boolean).join("\n");
  // Roadmap / framework / mission / research docs are the "what we are building" core → higher importance.
  const hot = /roadmap|framework|mission|prd|phases|self-improvement|deep-embodiment|research|overview|workflow/i.test(d.rel);
  try {
    await store.put({
      kind: "semantic",
      scope: "global",
      content,
      tags: ["omega-doc", d.program, ...d.headings.slice(0, 6).map((h) => h.toLowerCase().slice(0, 24))],
      importance: hot ? 0.9 : 0.6,
      metadata: { path: d.rel, title: d.title, program: d.program }
    });
  } catch (error) {
    // The write screen is right to refuse a page whose excerpt holds a credential-shaped value
    // (a page that teaches the screen carries one on purpose). Skip it; never print the value.
    if (!(error instanceof MemoryWriteBlockedError)) throw error;
    skipped.push(d.rel);
    continue;
  }
  n += 1;
}

console.log(`[knowledge] ingested ${n} docs into ${relative(ROOT, STORE_PATH)}`);
if (skipped.length > 0) {
  console.log(
    `[knowledge] skipped ${skipped.length} page(s) whose excerpt holds a credential-shaped value (refused by the write screen): ${skipped.join(", ")}`
  );
}
// Verify persistence + a sample recall.
const persisted = existsSync(STORE_PATH) ? statSync(STORE_PATH).size : 0;
console.log(`[knowledge] store size on disk: ${(persisted / 1024).toFixed(0)} KiB`);
const probe = await store.search({ text: "recursive self-improvement society growth law and mission", scopes: ["global"], limit: 5 });
console.log(`[knowledge] sample recall (top ${probe.length}):`);
for (const r of probe) console.log(`   score=${r.score.toFixed(3)}  ${r.record.metadata?.path ?? r.record.id}`);
