#!/usr/bin/env node
/**
 * Find source files that nothing in the repository refers to.
 *
 * This is the audit behind the 2026-08-20 archive of unreferenced code, written down so it can be re-run and
 * disagreed with instead of being an ad-hoc scan that happened once. Usage:
 *
 *     node scripts/find-unreferenced.mjs [--root <dir>] [--json]
 *
 * METHOD. One pass builds, for every tracked source file, the set of reference tokens it contains.
 * A candidate is unreferenced when NO OTHER FILE mentions any of its four reference forms: the
 * basename, the extensionless basename, the `.js` import form TypeScript emits, and the
 * repo-relative path.
 *
 * WHAT IT DELIBERATELY REFUSES TO DECIDE. Files whose extensionless stem is `index` (or another
 * stem shared by many files) are reported separately, never as candidates: `index` matches thousands
 * of unrelated mentions, so a zero-hit result would be meaningless and a non-zero one proves
 * nothing. The 2026-08-20 audit left five `deliverables/<name>/index.ts` barrels alone for exactly this
 * reason. A weak signal is not evidence, and "the tool said so" is not a reason to move a file.
 *
 * This tool PROPOSES. It moves nothing. Every real archive decision in this repository was made by
 * reading the file and writing down why — an audit that accepts its own first output is not an audit.
 */
import { readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * "Unreferenced" means different things per kind, so they are never mixed into one number.
 *
 *  - CODE has an importer or it is dead. A zero-inbound module is a real archive candidate.
 *  - DATA (fixtures, configs, scripts) has a reader or it is dead — same test, weaker certainty,
 *    because a shell script can be invoked by a human.
 *  - PROSE has no such contract. A report nobody links to is a report, not a corpse. Counted and
 *    listed separately so it can never inflate the candidate number, which is exactly how an audit
 *    that "proposed 1218 files" would have earned its rejection.
 */
const CODE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"]);
const DATA_EXT = new Set([".json", ".sh", ".yml", ".yaml"]);
const PROSE_EXT = new Set([".md"]);
/** Files that may be JUDGED as dead. */
const SOURCE_EXT = new Set([...CODE_EXT, ...DATA_EXT, ...PROSE_EXT]);
/**
 * Files that may REFER to another file. Strictly larger than the judged set, and the distinction is
 * load-bearing: an earlier version scanned only the judged set and therefore never opened a single
 * `.html`. It reported `design-review/browser-pane-harness.tsx` as dead while
 * `browser-pane-harness.html` line 29 loads it with `<script type="module" src="./…tsx">`. Acting on
 * that output would have archived a live harness that `apps/console/CONTRIBUTING.md` tells people to
 * use. Anything that can name a file gets read.
 */
const REFERENCING_EXT = new Set([
  ...SOURCE_EXT,
  ".html", ".htm", ".css", ".scss", ".astro", ".vue", ".svelte", ".txt", ".toml", ".ini", ".cfg",
  ".py", ".rb", ".go", ".rs", ".tpl", ".hbs", ".ejs", ".xml", ".env", ".lock", ".mdx"
]);
/** Stems too common to decide on. `index` is the motivating case; the rest are the same hazard. */
const AMBIGUOUS_STEMS = new Set(["index", "main", "types", "utils", "helpers", "constants", "README", "types.d"]);
const EXCLUDED = ["node_modules/", "/dist/", "dist/", ".omega/", "comparisons/", "trees/", "research/", "vendor/", ".claude/", "archive/", ".github/"];

const args = process.argv.slice(2);
const root = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : process.cwd());
const asJson = args.includes("--json");

function trackedFiles() {
  // `--others --exclude-standard` as well as `--cached`: an UNTRACKED file still refers to things.
  // Found the hard way — this repository's entire `docs/developer-guide/` is untracked, so a tracked
  // module whose only citation lives there read as unreferenced. Enumerating only the index makes the
  // tool blind to exactly the newest documentation, which is where fresh references live.
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 30 });
  return out.split("\0").filter((f) => f.length > 0 && !EXCLUDED.some((x) => f.includes(x)));
}

/** Every token in a file that could name another file. */
function referenceTokens(text) {
  const tokens = new Set();
  for (const m of text.matchAll(/[A-Za-z0-9_@.\-/]{2,}/g)) {
    const raw = m[0];
    tokens.add(raw);
    const base = raw.slice(raw.lastIndexOf("/") + 1);
    if (base.length > 1) tokens.add(base);
    const dot = base.lastIndexOf(".");
    if (dot > 0) tokens.add(base.slice(0, dot));
  }
  return tokens;
}

function main() {
  const files = trackedFiles();
  const sources = files.filter((f) => SOURCE_EXT.has(path.extname(f)));
  // Read a wider set than we judge — see REFERENCING_EXT. A Dockerfile has no extension at all.
  const referencing = files.filter(
    (f) => REFERENCING_EXT.has(path.extname(f)) || /(^|\/)(Dockerfile|Makefile|Procfile)/.test(f)
  );
  // token -> number of DISTINCT files mentioning it
  const mentions = new Map();
  const own = new Map();
  for (const f of referencing) {
    let text;
    try {
      if (statSync(path.join(root, f)).size > 4 << 20) continue;   // a multi-MB blob is data, not a reference
      text = readFileSync(path.join(root, f), "utf8");
    } catch { continue; }
    const tokens = referenceTokens(text);
    own.set(f, tokens);
    for (const t of tokens) mentions.set(t, (mentions.get(t) ?? 0) + 1);
  }

  // ENTRY POINTS ARE NOT DEAD. A test has no importer by design; a CLI script has no importer by
  // design. Treating "zero inbound imports" as "dead" is what turns this scan from an audit into a
  // list of 1,103 files nobody can act on. So an unreferenced file is only a candidate once it is
  // also unreachable as an entry point.
  const pkgRoots = new Set();
  const scriptText = [];
  for (const f of files) {
    if (path.basename(f) !== "package.json") continue;
    try {
      const manifest = JSON.parse(readFileSync(path.join(root, f), "utf8"));
      if (manifest.scripts) scriptText.push(Object.values(manifest.scripts).join("\n"));
      const dir = path.dirname(f);
      // A workspace package: `pnpm -r test` reaches its own test files.
      if (dir !== "." && manifest.name) pkgRoots.add(dir === "" ? "." : dir);
    } catch { /* an unreadable manifest reaches nothing */ }
  }
  const allScripts = scriptText.join("\n");
  const inWorkspacePackage = (f) => [...pkgRoots].some((d) => f.startsWith(`${d}/`));
  const namedInAScript = (f) => {
    const base = path.basename(f);
    if (allScripts.includes(f) || allScripts.includes(base)) return true;
    // A script that globs a directory reaches everything in it: `node --test docs/x/*.test.mjs`
    // names no file, yet runs them all. Matching on the directory prefix is the honest read.
    const dir = path.dirname(f);
    return dir !== "." && allScripts.includes(`${dir}/`);
  };
  /**
   * Why a file legitimately has no importer, or undefined if it has no excuse.
   *
   * Each clause below is a false positive this scan actually produced before it existed. A tool that
   * reports a Helm template as dead code has not found a defect, it has found its own blind spot.
   */
  const entryPointReason = (f) => {
    if (namedInAScript(f)) return "named in a package.json script";
    const base = path.basename(f);
    // Ambient declarations are pulled in by tsconfig `include`, never imported by name.
    if (/\.d\.[mc]?ts$/.test(base)) return "ambient type declaration (tsconfig include, not an import)";
    // Framework configs are discovered by filename convention by their own CLI.
    if (/^(astro|vite|vitest|next|tailwind|postcss|svelte|nuxt|rollup|webpack|eslint|playwright|jest|babel)\.config\./.test(base)
        || /^vite\.[\w.-]+\.config\./.test(base)) return "framework config found by convention";
    // Helm renders its whole templates/ directory; nothing imports a template.
    if (f.includes("/helm/") && f.includes("/templates/")) return "helm template (rendered, not imported)";
    // Generated caches are outputs. They are a tracking question, not an archiving one.
    if (/(^|\/)\.(astro|next|nuxt|svelte-kit|turbo|cache)\//.test(`/${f}`)) return "generated build cache (should it be tracked at all?)";
    if (/\.(test|spec)\.[mc]?[jt]sx?$/.test(base)) {
      return inWorkspacePackage(f) ? "test inside a workspace package (`pnpm -r test` reaches it)" : undefined;
    }
    return undefined;
  };

  const code = [], data = [], prose = [], undecidable = [], entryPoints = [];
  for (const f of sources) {
    const base = path.basename(f);
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    if (AMBIGUOUS_STEMS.has(stem)) { undecidable.push(f); continue; }
    const forms = [base, stem, `${stem}.js`, f];
    // Subtract this file's own mention of each form: a file naming itself is not a reference.
    const referenced = forms.some((form) => (mentions.get(form) ?? 0) - (own.get(f)?.has(form) ? 1 : 0) > 0);
    if (referenced) continue;
    const excuse = entryPointReason(f);
    if (excuse !== undefined) { entryPoints.push([f, excuse]); continue; }
    if (CODE_EXT.has(ext)) code.push(f);
    else if (DATA_EXT.has(ext)) data.push(f);
    else if (PROSE_EXT.has(ext)) prose.push(f);
  }
  const candidates = [...code, ...data];

  if (asJson) {
    process.stdout.write(JSON.stringify({ root, scanned: sources.length, code, data, prose, undecidable, reachableEntryPoints: entryPoints.length }, null, 2) + "\n");
    return;
  }
  process.stdout.write(`unreferenced scan: ${root}\n`);
  process.stdout.write(`  files judged                         : ${sources.length}\n`);
  process.stdout.write(`  files read for references            : ${referencing.length}\n`);
  process.stdout.write(`  CODE with no importer                : ${code.length}   <- archive candidates\n`);
  process.stdout.write(`  DATA with no reader                  : ${data.length}   <- archive candidates\n`);
  process.stdout.write(`  prose with no inbound link           : ${prose.length}   (normal for a report; NOT a candidate)\n`);
  process.stdout.write(`  reachable entry points (no importer, but not dead): ${entryPoints.length}\n`);
  process.stdout.write(`  undecidable (common stem, not judged): ${undecidable.length}\n\n`);
  for (const c of code) process.stdout.write(`  CODE  ${c}\n`);
  for (const c of data) process.stdout.write(`  DATA  ${c}\n`);
  process.stdout.write("\nThis tool PROPOSES. Read each file and write down why before moving anything.\n");
}
main();
