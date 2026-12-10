/**
 * Executable-snippet gate for `docs/memory/` and `docs/developer-guide/`.
 *
 * `check-citations.mjs` asks whether a `file:line` reference still resolves. Nothing asked the
 * older, blunter question: DOES THE CODE ON THE PAGE RUN?
 *
 * On 2026-08-20 the answer, for the first example in `00-quickstart.md`, was no. It threw on its
 * third line:
 *
 *   Refusing to store a memory record the read path would reject (scope must be a string;
 *   tags must be an array; importance must be a number)
 *
 * Every parameter in it was wrong. `scope` is a string union, not `{ userId }`. `tags` and
 * `importance` are required with no defaults, deliberately. `MemoryQuery` takes `text`/`scopes[]`,
 * not `query`/`scope{}`. And every one of the 30 external backends is documented as `new X({...})`
 * when its constructor is PRIVATE and the real entry point is `await X.open({...})`.
 *
 * None of that was catchable by a citation checker, a typecheck, or the 7,332-test suite: markdown
 * is not compiled and not imported. The only thing that finds it is running it.
 *
 * WHAT THIS GATE DOES NOT DO, and why. It does not demand that every block pass. A backend doc
 * SHOULD contain a Pinecone example that needs a Pinecone key. So each failure is classified, and
 * only the classes that indicate a WRONG PAGE fail the build:
 *
 *   environment  - needs a live service, an optional npm package, or credentials  -> skip
 *   fragment     - continues a previous block (`store is not defined`)            -> skip
 *   defect       - anything else: the page says something the library will not do -> FAIL
 *
 * A baseline pins the defects that are known and not yet fixed, so the gate is green today and any
 * NEW one is loud. Shrink the baseline; never grow it without saying why in the commit.
 *
 * KNOWN GAP — recorded outputs are NOT verified. This gate proves a snippet RUNS. It does not check
 * that the ``` block underneath it still shows what the snippet actually prints. Those are two sides
 * of one contract and only one is checked, which is the same defect shape this repo keeps finding
 * elsewhere.
 *
 * It is not hypothetical: `03-using-it.md` carried an output block reading `6.7000 / 10.7000 /
 * 1.7000` via `ent:proper:etl`, with prose explaining the score as `0.425 × 4` at TWO hops. The
 * measured values are `5.8200 / 9.8200 / 2.2200` via `ent:noun_phrase:nightly etl job`, and the
 * arithmetic is `0.5 × 4` at ONE hop. The snippet ran fine; its recorded output had drifted.
 *
 * An automated version was attempted and NOT shipped, because it cannot currently tell program
 * output from an illustrative table: pairing a code fence with the next plain fence flagged
 * `13-api-reference.md`'s constant table as "stale output" when the prose says the printing code is
 * not shown. Making this checkable needs a convention the docs do not yet have — an explicit marker
 * on blocks that are literal stdout. Until then, recorded outputs are verified by hand when a
 * snippet is touched.
 *
 *   node docs/memory/scripts/check-snippets.mjs            # gate (exit 1 on a new defect)
 *   node docs/memory/scripts/check-snippets.mjs --report   # full classification, always exit 0
 *   node docs/memory/scripts/check-snippets.mjs --update   # rewrite the baseline
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withSignInGuardNodeOptions } from "../../../scripts/lib/no-sign-in-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// Both documentation sets that promise runnable code. `docs/memory/` is the deep reference; the
// developer guide is the front door, and its README states outright that "every code block in this
// guide was executed against the built package before it was written down". That promise was kept by
// hand, which is exactly the kind of promise that decays — so it is checked here too.
const DOC_DIRS = [
  { dir: resolve(HERE, ".."), label: "docs/memory" },
  { dir: resolve(HERE, "../../developer-guide"), label: "docs/developer-guide" },
];
const REPO = resolve(HERE, "../../..");
const BASELINE = join(HERE, "snippet-baseline.json");
const TSX = join(REPO, "node_modules/.bin/tsx");
const PER_BLOCK_TIMEOUT_MS = 25_000;

/** A block is only runnable if it imports the packages — the rest are prose fragments. */
const IMPORTS_CORE = /\bimport\b[\s\S]*?from\s+["']@omega\/(?:core|memory)(?:\/[^"']*)?["']/;
const FENCE = /```(?:ts|typescript|js|javascript)[^\n]*\n([\s\S]*?)```/g;

/**
 * Classify a failure. ORDER MATTERS: environment causes are checked before defect causes, because
 * a missing service produces errors that look like API misuse if you squint (`fetch failed` from a
 * store whose constructor was fine).
 */
export function classify(stderr, after = "") {
  const e = stderr ?? "";
  // The sign-in guard refused something (a browser opener, a Keychain read, the real codex or
  // claude). That is never an environment skip or a documented refusal, whatever else stderr says.
  const signIn = SIGN_IN_REFUSED.exec(e);
  if (signIn !== null) {
    const first = /^ {2}- (.+)$/m.exec(e.slice(signIn.index))?.[1] ?? "(the guard's report named no command)";
    return { kind: "sign-in", why: `reached a sign-in: ${first}` };
  }
  // A DEMONSTRATION, not a defect. Some snippets exist to show that the library REFUSES something —
  // agent self-approval on a promotion, an unbound document, a tampered bundle. They throw by
  // design, and the page quotes the refusal underneath.
  //
  // The test is exact rather than a guess: take a distinctive run of the thrown message and look for
  // it in the prose/output that follows the block. If the page already documents this exact error,
  // the snippet did what the page says it does. Measured example: `03-using-it.md` §3.10 demonstrates
  // that only a human may approve a promotion, and the gate was calling that a defect.
  const message = /(?:\w*Error): ([^\n]{24,})/.exec(e)?.[1];
  if (message !== undefined && after.length > 0) {
    const probe = message.slice(0, 48).trim();
    const squeeze = (v) => v.replace(/\s+/g, " ");
    if (probe.length >= 24 && squeeze(after).includes(squeeze(probe))) {
      return { kind: "demonstration", why: `documented refusal: ${probe.slice(0, 60)}…` };
    }
  }
  if (/ERR_MODULE_NOT_FOUND|OptionalDependencyError|Cannot find (?:package|module)/.test(e)) {
    return { kind: "environment", why: "needs an optional npm package" };
  }
  // A template block fails on its own placeholder: `open '<dataset-root>/…'` is the page telling
  // the reader where to fill in, not a claim the library rejects. The angle brackets are the tell.
  if (/ENOENT[^\n]*'<[^'<>\n]*>/.test(e)) {
    return { kind: "environment", why: "reads a `<placeholder>` path — a fill-in template, not a defect" };
  }
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|spawn \w+ ENOENT|ETIMEDOUT|-> 40[34]:/.test(e)) {
    return { kind: "environment", why: "needs a live service" };
  }
  // A host can have the psql client installed without a PostgreSQL server. Unlike the Node
  // drivers, psql reports an unavailable endpoint in text instead of ECONNREFUSED/ENOENT.
  // Match its connection diagnostic, not arbitrary SQL errors containing the same words.
  const psqlUnavailable = /psql: error: connection to server (?:at [^\r\n]+|on socket "[^"\r\n]+") failed: Connection refused(?:\r?\n|$)/.test(e)
    || /psql: error: connection to server on socket "[^"\r\n]+" failed: No such file or directory(?:\r?\n|$)/.test(e);
  if (psqlUnavailable && !/\b(?:ERROR|FATAL|PANIC):/.test(e)) {
    return { kind: "environment", why: "needs a live PostgreSQL service — snippet not executed" };
  }
  if (/credentials are required|API_KEY|a REST url is required|apiKey|sessionToken/i.test(e)) {
    return { kind: "environment", why: "needs credentials" };
  }
  if (/ReferenceError: \w+ is not defined|has already been declared/.test(e)) {
    return { kind: "fragment", why: "continues a previous block" };
  }
  const m = /(\w*Error): ([^\n]*)/.exec(e);
  return { kind: "defect", why: m ? `${m[1]}: ${m[2]}`.slice(0, 120) : "failed with no recognisable error" };
}

function extract() {
  const blocks = [];
  for (const { dir, label } of DOC_DIRS) {
   if (!existsSync(dir)) continue;
   for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const src = readFileSync(join(dir, file), "utf8");
    let n = 0;
    FENCE.lastIndex = 0;
    for (let m = FENCE.exec(src); m !== null; m = FENCE.exec(src)) {
      n += 1;
      if (!IMPORTS_CORE.test(m[1])) continue;
      blocks.push({
        id: `${label === "docs/memory" ? "" : "guide:"}${file}#${n}`,
        file: `${label}/${file}`,
        line: src.slice(0, m.index).split("\n").length,
        code: m[1],
        // The prose+output that FOLLOWS the block. A snippet whose thrown error is quoted there is
        // demonstrating a refusal on purpose — see `classify`.
        after: src.slice(m.index + m[0].length, m.index + m[0].length + 1200),
      });
    }
   }
  }
  return blocks;
}

/** The line the sign-in guard prints before the list of what a run tried. */
const SIGN_IN_REFUSED = /Tests must not reach a real sign-in/;

/**
 * The environment a snippet runs in: the caller's, with the test sign-in guard loaded into every Node
 * process through NODE_OPTIONS (tsx and the process it starts for the snippet). A snippet that opens
 * a browser, reads the macOS Keychain or starts the real `codex` or `claude` is refused, and the guard's
 * exit hook fails it even when the snippet caught the refusal.
 */
export function snippetEnv(parent = process.env) {
  const env = { ...parent, NODE_OPTIONS: withSignInGuardNodeOptions(parent.NODE_OPTIONS ?? "") };
  // The snippet's process owns its refusals, not a test runner this gate was started under.
  delete env.OMEGA_SIGN_IN_GUARD_REPORT;
  return env;
}

/** Run one snippet file with tsx under the sign-in guard; never rejects. */
export function runSnippet(file, cwd, env = process.env) {
  return new Promise((res) => {
    const p = spawn(TSX, [file], { cwd, timeout: PER_BLOCK_TIMEOUT_MS, env: snippetEnv(env) });
    let err = "";
    p.stderr.on("data", (d) => { err += d; });
    p.stdout.on("data", () => {});
    p.on("close", (code) => res({ code, err: err.slice(0, 4000) }));
    p.on("error", (e) => res({ code: -1, err: String(e) }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
const args = new Set(process.argv.slice(2));
if (!existsSync(TSX)) {
  process.stderr.write(`snippet gate: ${TSX} not found — run pnpm install\n`);
  process.exit(2);
}

// Snippets write relative to their cwd (`./.omega/memory.json`, `./backup.json`, ...). Run from the
// repository root, they wrote into the checkout, over a developer's own `.omega/` state. So every run
// gets a throwaway directory OUTSIDE the checkout that holds the snippet files and is their cwd, with
// the repo's `node_modules` linked in and `"type": "module"` declared so `@omega/*` imports and
// top-level `await` resolve exactly as they did from the root. Removed on exit, whatever the verdict.
const WORK = mkdtempSync(join(tmpdir(), "omega-doc-snippets-"));
process.on("exit", () => rmSync(WORK, { recursive: true, force: true }));
symlinkSync(join(REPO, "node_modules"), join(WORK, "node_modules"), "junction");
writeFileSync(join(WORK, "package.json"), `${JSON.stringify({ private: true, type: "module" })}\n`);

const blocks = extract();
const results = [];
for (const b of blocks) {
  const f = join(WORK, `${b.id.replace(/[^\w.#-]/g, "_")}.ts`);
  writeFileSync(f, b.code);
  const r = await runSnippet(f, WORK);
  const verdict = r.code === 0 && !SIGN_IN_REFUSED.test(r.err) ? { kind: "pass", why: "" } : classify(r.err, b.after);
  results.push({ ...b, ...verdict, code: undefined });
  process.stderr.write(verdict.kind === "pass" ? "." : verdict.kind === "defect" || verdict.kind === "sign-in" ? "!" : "s");
}
process.stderr.write("\n");

const defects = results.filter((r) => r.kind === "defect");
// A snippet that reached a sign-in always fails: no baseline entry covers it.
const signIns = results.filter((r) => r.kind === "sign-in");
const counts = results.reduce((a, r) => ({ ...a, [r.kind]: (a[r.kind] ?? 0) + 1 }), {});

if (args.has("--report")) {
  for (const r of results) {
    if (r.kind === "pass") continue;
    process.stdout.write(`${r.kind.padEnd(12)} ${r.file}:${r.line}  ${r.why}\n`);
  }
}
process.stdout.write(
  `\nsnippets: ${results.length} runnable | pass ${counts.pass ?? 0} | ` +
  `environment ${counts.environment ?? 0} | fragment ${counts.fragment ?? 0} | demonstration ${counts.demonstration ?? 0} | defect ${defects.length}` +
  `${signIns.length > 0 ? ` | sign-in ${signIns.length}` : ""}\n`
);
for (const r of signIns) process.stdout.write(`SIGN-IN  ${r.file}:${r.line}  ${r.why}\n`);

if (args.has("--update")) {
  writeFileSync(BASELINE, `${JSON.stringify({ defects: defects.map((d) => d.id).sort() }, null, 2)}\n`);
  process.stdout.write(`baseline updated: ${defects.length} known defects\n`);
  process.exit(0);
}
if (args.has("--report")) process.exit(0);

const known = new Set(existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")).defects : []);
const fresh = defects.filter((d) => !known.has(d.id));
const fixed = [...known].filter((id) => !defects.some((d) => d.id === id));

for (const d of fresh) process.stdout.write(`NEW DEFECT  ${d.file}:${d.line}  ${d.why}\n`);
if (fixed.length > 0) {
  process.stdout.write(`\n${fixed.length} baselined defect(s) now pass — re-run with --update to shrink the baseline:\n`);
  for (const id of fixed) process.stdout.write(`  fixed: ${id}\n`);
}
process.exit(fresh.length > 0 || signIns.length > 0 ? 1 : 0);
}
