#!/usr/bin/env node
/**
 * Product-boundary history gate — the publish check the tree scanner structurally cannot be.
 *
 * `check-product-boundary.mjs` is 754 lines and never invokes git once. It reads the WORKING TREE:
 * it walks the workspace packages, parses sources with the TypeScript compiler, and checks imports
 * and dependency edges. That is the right tool for "does this checkout mix framework and managed
 * code", and it is incapable of answering the only question that matters before a public push:
 * **does this branch's reachable history contain a private object?**
 *
 * A file deleted in a later commit is still a reachable blob. So a branch can pass the tree scanner
 * cleanly and still publish `packages/server` to the world the moment someone runs `git log -p`.
 * That is not hypothetical: the audit measured 1,696 private objects reachable from the release
 * branch, and named a live GCP service-account principal and an 869 KB operator-prompt dump.
 *
 * SEPARATE FILE, NOT A FLAG on the tree scanner. They answer different questions, take different
 * inputs (a ref versus a checkout), and fail differently. `pnpm check:product-boundary` keeps its
 * meaning; `pnpm check:product-boundary:history` is the publish gate.
 *
 * IT DOES NOT FORK THE RULES. `product-boundary.json` stays the single source of truth for what
 * "private" means; this reads it. A second copy of the private-path list is the drift this program
 * exists to remove.
 *
 * NEVER PRINTS A SECRET. A hit reports the rule name, the blob sha and the path — never the matched
 * bytes. A gate whose output has to be redacted before it can be pasted into a receipt is not a gate
 * you can use.
 *
 * Usage:
 *   node scripts/check-product-boundary-history.mjs --ref public/v1-oss
 *   node scripts/check-product-boundary-history.mjs --ref er/omega-candidate   # the control
 *   node scripts/check-product-boundary-history.mjs --ref HEAD --repo /path/to/other/repo
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CURATED_JSONL_EVIDENCE } from "./check-repository-hygiene.mjs";
import { objectInfo, scanBlobContents } from "./product-boundary-history-objects.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Where `product-boundary.json` lives. Always this script's own repository — the rules are ours. */
const POLICY_ROOT = path.resolve(HERE, "..");
/**
 * Which repository's history to scan. Defaults to this one; `--repo` points it elsewhere so the
 * fixture test can build a throwaway repository and scan THAT. Without this the gate always scanned
 * its own repo no matter what directory it was invoked from, which would have made the fixture test
 * silently assert against the wrong tree — a green test proving nothing.
 */
let REPO_ROOT = POLICY_ROOT;

/** Blobs larger than this are not scanned for secret patterns — reading them all would be the scan. */
const DEFAULT_CONTENT_MAX_BYTES = 5 * 1024 * 1024;
/**
 * A non-source blob larger than this is FLAGGED as a probable dump rather than skipped.
 *
 * The audit's operator-prompt dump was 868,978 bytes, which sails under any megabyte-scale cap. Size
 * is the only cheap signal for a dump, so the threshold has to be near the artefact it was chosen to
 * catch, not near the limit of what is convenient to read.
 */
const DEFAULT_DUMP_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_OBJECTS = 400_000;

/** Extensions treated as source, and therefore exempt from the dump-size rule. */
const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".yaml", ".yml",
  ".css", ".html", ".sh", ".py", ".toml", ".sql", ".txt", ".snap", ".lock"
]);

/**
 * Content rules. Each is a SHAPE, deliberately narrow: a rule that fires on the word "password"
 * teaches everyone to ignore the gate.
 */
const CONTENT_RULES = [
  { name: "gcp-service-account-key", re: /"type"\s*:\s*"service_account"/ },
  { name: "gcp-service-account-principal", re: /[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.iam\.gserviceaccount\.com/ },
  { name: "private-key-block", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "aws-access-key-id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "slack-token", re: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: "openai-key", re: /\bsk-[A-Za-z0-9]{32,}\b/ },
  { name: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/ }
];

/** Filenames the audit named by hand. Belt and braces over the shape rules above. */
const PATH_DENYLIST = [/(^|\/)examples\/terminal-bench\/run-ladder\.sh$/];

/**
 * REVIEWED SYNTHETIC FIXTURES, keyed by BLOB SHA, in `product-boundary-history-reviewed.json`.
 *
 * Every shape rule above fires on test fixtures, because a good fake key is shaped like a real one.
 * A gate that reports false positives on the branch it exists to clear is a gate everyone learns to
 * ignore, so they have to be resolved — but NOT by exempting a path.
 *
 * A path allowlist (`**\/*.test.ts`) would be the obvious move and it is wrong: it would exempt every
 * future test file too, so the first real key someone pastes into a test would sail through. Keying on
 * the blob sha instead makes the exemption:
 *
 *   EXACT        — it clears precisely the bytes that were reviewed, and nothing else.
 *   TAMPER-EVIDENT — change one character of the file and the sha changes, so the gate fires again.
 *   AUDITABLE    — each entry carries the path, the rules and the reason it was cleared, and every
 *                  use is REPORTED in the run's output rather than silently subtracted. `rules`
 *                  lists every CONTENT_RULE the blob fires, and the gate reads every rule, not the
 *                  first one: a blob is cleared only when the rules it fires are exactly the rules
 *                  it was reviewed for. A match of a rule the entry does not list is never cleared
 *                  under another rule's review.
 *
 * Each entry was read and confirmed synthetic: placeholder service-account principals (project
 * names such as `y`, `proj`, `my-project`, `example`), AWS documentation key ids, self-marked
 * tokens (EXAMPLE, FAKE, CANARY, sequential alphabets), and private-key headers with no key body.
 * The list lives in a data file so a re-review after a fixture edit is a reviewed diff of one entry.
 */
const REVIEWED_FILE = path.join(HERE, "product-boundary-history-reviewed.json");

export function loadReviewedBlobs(file = REVIEWED_FILE) {
  const entries = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(entries)) throw new Error(`${file} must hold an array`);
  const ruleNames = new Set(CONTENT_RULES.map((rule) => rule.name));
  const reviewed = new Map();
  for (const entry of entries) {
    if (entry && Object.hasOwn(entry, "rule")) {
      throw new Error(`${file}: ${entry.sha} has a single "rule"; an entry lists every rule its blob fires in "rules"`);
    }
    if (!/^[0-9a-f]{40}$/.test(entry?.sha ?? "") || !entry.path || !Array.isArray(entry.rules) || entry.rules.length === 0 || !entry.reason) {
      throw new Error(`${file}: every entry needs sha, path, rules (a non-empty list) and reason`);
    }
    for (const rule of entry.rules) {
      if (!ruleNames.has(rule)) throw new Error(`${file}: ${entry.sha} names rule ${JSON.stringify(rule)}, which is not a content rule`);
    }
    if (new Set(entry.rules).size !== entry.rules.length) throw new Error(`${file}: ${entry.sha} lists a rule twice`);
    if (reviewed.has(entry.sha)) throw new Error(`${file}: duplicate sha ${entry.sha}`);
    reviewed.set(entry.sha, { path: entry.path, rules: orderedRules(entry.rules), reason: entry.reason });
  }
  return reviewed;
}

/** Rule names in CONTENT_RULES order, so two lists of the same rules compare equal. */
function orderedRules(names) {
  return CONTENT_RULES.map((rule) => rule.name).filter((name) => names.includes(name));
}

function arg(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? fallback : process.argv[index + 1];
}

function git(args, options = {}) {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 1024 * 1024 * 512, ...options });
}

/** Turn one `product-boundary.json` glob into an anchored regex. Shared with the tree scanner's semantics. */
function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = escaped.replace(/\*\*\//g, "(?:.*/)?").replace(/\*\*/g, ".*").replace(/(?<!\.)\*/g, "[^/]*");
  return new RegExp(`^${body}$`);
}

/**
 * Load the private surface from `product-boundary.json`.
 *
 * `privatePaths` are matched as PATH SEGMENT PREFIXES, never as substrings: `deploy` must match
 * `deploy/x` and not `mydeploy/x` or `docs/deploying.md`. Getting this wrong is how a history scan
 * comes back with a plausible-looking count that means nothing.
 */
function loadPolicy() {
  const policy = JSON.parse(readFileSync(path.join(POLICY_ROOT, "product-boundary.json"), "utf8"));
  const semantic = [];
  for (const rule of policy.semanticPrivatePaths ?? []) {
    semantic.push({
      name: rule.name,
      forbidden: (rule.forbiddenPaths ?? []).map(globToRegExp),
      allowed: (rule.allowedPaths ?? []).map(globToRegExp)
    });
  }
  return {
    privatePaths: policy.privatePaths ?? [],
    privatePackageNames: new Set(policy.privatePackageNames ?? []),
    semantic
  };
}

function privatePathHit(objectPath, policy) {
  for (const prefix of policy.privatePaths) {
    if (objectPath === prefix || objectPath.startsWith(`${prefix}/`)) {
      return { rule: "private-path", detail: prefix };
    }
  }
  for (const rule of policy.semantic) {
    if (rule.forbidden.some((re) => re.test(objectPath)) && !rule.allowed.some((re) => re.test(objectPath))) {
      return { rule: "semantic-private-path", detail: rule.name };
    }
  }
  if (PATH_DENYLIST.some((re) => re.test(objectPath))) {
    return { rule: "denylisted-path", detail: "named by the boundary audit" };
  }
  return undefined;
}

/** Every blob reachable from `ref`, with the path git last saw it at. */
function reachableBlobs(ref, maxObjects) {
  const out = git(["rev-list", "--objects", ref]);
  const blobs = [];
  let scanned = 0;
  for (const line of out.split("\n")) {
    if (line === "") continue;
    scanned += 1;
    if (scanned > maxObjects) {
      throw new Error(
        `refusing to continue: more than ${maxObjects} reachable objects. Raise --max-objects deliberately; ` +
          "a scan that silently gives up is worse than one that says it did."
      );
    }
    const space = line.indexOf(" ");
    if (space === -1) continue; // a commit or a tag: no path, nothing to path-check
    blobs.push({ sha: line.slice(0, space), path: line.slice(space + 1) });
  }
  return { blobs, scanned };
}

/** Every content rule the bytes fire, in CONTENT_RULES order (empty when none does). */
export function contentRulesFired(body) {
  if (!body) return [];
  return CONTENT_RULES.filter((rule) => rule.re.test(body)).map((rule) => rule.name);
}

/** The first content rule the bytes fire, or undefined: for checking that a file names no shape. */
export function firstContentRule(body) {
  return contentRulesFired(body)[0];
}

function isSourcePath(objectPath) {
  return SOURCE_EXTENSIONS.has(path.extname(objectPath).toLowerCase());
}

function main() {
  REPO_ROOT = path.resolve(arg("--repo", POLICY_ROOT));
  const ref = arg("--ref");
  if (!ref) {
    console.error("Usage: node scripts/check-product-boundary-history.mjs --ref <ref>");
    process.exit(2);
  }
  const contentMax = Number(arg("--content-max-bytes", DEFAULT_CONTENT_MAX_BYTES));
  const dumpMax = Number(arg("--dump-max-bytes", DEFAULT_DUMP_MAX_BYTES));
  const maxObjects = Number(arg("--max-objects", DEFAULT_MAX_OBJECTS));

  let resolved;
  try {
    resolved = git(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  } catch {
    console.error(`product-boundary-history: cannot resolve ref ${JSON.stringify(ref)}`);
    process.exit(2);
  }

  const startedAt = Date.now();
  const policy = loadPolicy();
  const reviewedBlobs = loadReviewedBlobs();
  const { blobs, scanned } = reachableBlobs(ref, maxObjects);

  const violations = [];
  const exempted = [];
  const contentCandidates = [];
  for (const blob of blobs) {
    const hit = privatePathHit(blob.path, policy);
    if (hit) {
      violations.push({ kind: hit.rule, sha: blob.sha, path: blob.path, detail: hit.detail });
      continue; // already condemned; reading its bytes adds nothing
    }
    contentCandidates.push(blob);
  }

  // Every candidate comes back typed, or this throws: trees carry no content of their own, and a
  // blob the batch did not type would otherwise go unread.
  const info = objectInfo(REPO_ROOT, contentCandidates.map((b) => b.sha));
  const toScan = [];
  for (const blob of contentCandidates) {
    if (info.get(blob.sha).type === "tree") continue;
    const size = info.get(blob.sha).size;
    // The curated evidence the hygiene gate admits by exact path is not a dump; one list, not two.
    if (size > dumpMax && !isSourcePath(blob.path) && !CURATED_JSONL_EVIDENCE.has(blob.path)) {
      violations.push({
        kind: "oversized-non-source-blob",
        sha: blob.sha,
        path: blob.path,
        detail: `${size} bytes exceeds the ${dumpMax}-byte dump threshold`
      });
      continue;
    }
    if (size > contentMax) {
      violations.push({
        kind: "unscannable-blob",
        sha: blob.sha,
        path: blob.path,
        detail: `${size} bytes exceeds --content-max-bytes; FLAGGED rather than skipped`
      });
      continue;
    }
    toScan.push(blob);
  }
  const contentRules = scanBlobContents(REPO_ROOT, toScan, info, contentRulesFired);
  for (const blob of toScan) {
    const fired = contentRules.get(blob.sha);
    if (fired.length === 0) continue;
    const rule = fired.join(", ");
    const reviewed = reviewedBlobs.get(blob.sha);
    // Cleared only for exactly the rules it was reviewed for: one unlisted rule, and it is not.
    if (reviewed && reviewed.rules.join(", ") === rule) {
      exempted.push({ sha: blob.sha, path: blob.path, rule, reason: `${reviewed.path} — ${reviewed.reason}` });
      continue;
    }
    const mismatch = reviewed ? `; the registry reviewed these bytes for ${reviewed.rules.join(", ")} only, so they are not cleared` : "";
    violations.push({ kind: "secret-shape", sha: blob.sha, path: blob.path, detail: `${rule}${mismatch}` });
  }

  const durationMs = Date.now() - startedAt;
  console.log(`product-boundary-history: ref ${ref} (${resolved.slice(0, 12)})`);
  console.log(`  reachable objects scanned: ${scanned}`);
  console.log(`  blobs with a path:         ${blobs.length}`);
  console.log(`  duration:                  ${durationMs} ms`);
  // Exemptions are REPORTED, never silently subtracted: a cleared hit an operator cannot see is
  // indistinguishable from a rule that never fired.
  if (exempted.length > 0) {
    console.log(`  reviewed synthetic fixtures cleared: ${exempted.length}`);
    for (const e of exempted) console.log(`    [${e.rule}] ${e.sha.slice(0, 12)} ${e.path} — ${e.reason}`);
  }
  const staleExemptions = [...reviewedBlobs.keys()].filter(
    (sha) => !exempted.some((e) => e.sha === sha) && blobs.some((b) => b.sha === sha)
  );
  if (staleExemptions.length > 0) {
    console.log(`  NOTE: ${staleExemptions.length} reviewed sha(s) are reachable but no longer match a rule.`);
  }

  if (violations.length === 0) {
    console.log("  verdict: CLEAN — 0 private objects reachable from this ref.");
    process.exit(0);
  }

  const byKind = new Map();
  for (const v of violations) byKind.set(v.kind, (byKind.get(v.kind) ?? 0) + 1);
  console.log(`  verdict: FAIL — ${violations.length} private object(s) reachable.`);
  for (const [kind, count] of [...byKind].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${kind}: ${count}`);
  }
  // Bounded output by default: the count is the finding, and a full listing of 1,696 rows helps
  // nobody. `--all` lists every one, for the reviewer who has to clear them.
  const shown = process.argv.includes("--all") ? violations : violations.slice(0, 25);
  console.log(`  ${shown.length === violations.length ? "all" : "first 25"}, by sha and path (never the matched bytes):`);
  for (const v of shown) {
    console.log(`    [${v.kind}] ${shown === violations ? v.sha : v.sha.slice(0, 12)} ${v.path} (${v.detail})`);
  }
  if (violations.length > shown.length) console.log(`    … and ${violations.length - shown.length} more.`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    // Exit 2, never 1 and never 0: a scan that did not run is neither a clean scan nor a finding.
    console.error(`product-boundary-history: ERROR — ${error instanceof Error ? error.message : String(error)}`);
    console.error("  verdict: NOT RUN — nothing was cleared.");
    process.exit(2);
  }
}
