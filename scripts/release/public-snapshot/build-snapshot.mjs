#!/usr/bin/env node
// Builds the single-commit public source snapshot of a release tip, locally, reproducibly.
//
//   node scripts/release/public-snapshot/build-snapshot.mjs \
//     --ref <release tip> --out <new empty directory> [--expect-tree <sha>] \
//     [--papers <papers spec.json>] [--receipt <file>] [--check-reproducible]
//
// The snapshot is a new repository with branch `main` holding one root commit whose tree is
// byte-identical to `<ref>^{tree}`. Its author, committer, date and message are fixed (the date is
// the release tip's committer date), so the commit hash is the same on every rebuild. With
// `--papers`, a second root commit is added under a tag: the research tree named in the spec, plus
// its frozen runner, after the spec's scrub (see papers-overlay.mjs).
//
// It never adds a remote, pushes or publishes. Every gate runs inside the snapshot, and the build
// fails on the first gate that does not pass, after recording all of them in the receipt.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildMapping, copyOverlay, extractArchive, placeFrozenFiles, readFrozenList, sha256File, validateRules, writeMapping,
} from "./papers-overlay.mjs";
import {
  absentStringsGate, boundaryHistoryGate, gitleaksCanaryGate, gitleaksConfigGate, gitleaksGate, hygieneGate, releaseTextGate,
  securityPolicyGate, toolVersion, trufflehogGate,
} from "./snapshot-gates.mjs";
import { pythonVersion } from "./toml-read.mjs";
import {
  assertEmptyDirectory, attributesThatChangeArchives, commitTree, committerDate, exportTree, fetchLocalRef, git,
  initRepository, packAndVerify, removeDirectory, repositoryFacts, resolveCommit, setRef, stageAll, treeOf,
} from "./snapshot-git.mjs";

export const DEFAULT_MESSAGE = "Initial public release of Omega\n";

function fail(message) {
  throw new Error(message);
}

function recordGate(receipt, result) {
  receipt.gates.push(result);
  return result.ok;
}

function requireGates(receipt, stage) {
  const failed = receipt.gates.filter((gate) => !gate.ok).map((gate) => gate.name);
  if (failed.length > 0) fail(`${stage}: gate(s) failed: ${failed.join(", ")}`);
}

async function buildMain({ source, ref, out, branch, message, date, expectTree, runGates, skipTrufflehog, receipt }) {
  const sourceCommit = resolveCommit(source, ref);
  const sourceTree = treeOf(source, sourceCommit);
  const archiveAttributes = attributesThatChangeArchives(source, sourceCommit);
  if (archiveAttributes.length > 0) fail(`export-ignore/export-subst in ${archiveAttributes.join(", ")} would make the archive differ from the tree`);
  const commitDate = date ?? committerDate(source, sourceCommit);

  assertEmptyDirectory(out);
  await exportTree(source, sourceCommit, out);
  initRepository(out, { branch });
  const tree = stageAll(out);
  if (tree !== sourceTree) fail(`snapshot tree ${tree} differs from ${ref}^{tree} ${sourceTree}`);
  if (expectTree && tree !== expectTree) fail(`snapshot tree ${tree} differs from the expected tree ${expectTree}`);
  receipt.source = { ref, commit: sourceCommit, tree: sourceTree };

  if (runGates) {
    recordGate(receipt, hygieneGate(out));
    recordGate(receipt, securityPolicyGate(out));
    // The public text is the curated release notes: no raw changeset, no hand-written changelog.
    recordGate(receipt, releaseTextGate(out));
    // One check of main's config covers every gitleaks gate: the papers and history gates use it too.
    // Its text (exact reviewed values, read the same by a TOML parser), then its behaviour (gitleaks
    // still reports fresh canaries with it).
    recordGate(receipt, gitleaksConfigGate(join(out, ".gitleaks.toml")));
    recordGate(receipt, gitleaksCanaryGate(join(out, ".gitleaks.toml")));
    recordGate(receipt, gitleaksGate(out, { mode: "dir" }));
    if (!skipTrufflehog) recordGate(receipt, trufflehogGate(out));
    requireGates(receipt, "main tree");
  }

  const commit = commitTree(out, tree, { message, date: commitDate });
  setRef(out, `refs/heads/${branch}`, commit);
  receipt.main = { branch, commit, tree, date: commitDate, files: git(["ls-files"], { cwd: out }).split("\n").filter(Boolean).length };
  return { commit, tree };
}

export function loadPapersSpec(path) {
  const spec = JSON.parse(readFileSync(path, "utf8"));
  for (const field of ["ref", "prefix", "frozenFiles", "frozenFilesSha256", "placements", "roots", "rules", "tag", "message"]) {
    if (spec[field] === undefined) fail(`papers spec ${path} is missing ${field}`);
  }
  if (!/^[a-z0-9][a-z0-9/._-]*$/.test(spec.prefix) || spec.prefix.includes("..")) fail("papers prefix must be a plain relative path");
  if (!/^[A-Za-z0-9][A-Za-z0-9/._-]*$/.test(spec.tag)) fail("papers tag must be a plain tag name");
  validateRules(spec.rules);
  return spec;
}

async function buildPapers({ source, spec, out, workDirectory, runGates, skipTrufflehog, receipt }) {
  const papersCommit = resolveCommit(source, spec.ref);
  const baseTree = treeOf(source, papersCommit);
  if (spec.expectBaseTree && baseTree !== spec.expectBaseTree) fail(`papers base tree ${baseTree} differs from ${spec.expectBaseTree}`);
  const frozenListSha = sha256File(spec.frozenFiles);
  if (frozenListSha !== spec.frozenFilesSha256) fail(`frozen file list hash ${frozenListSha} differs from ${spec.frozenFilesSha256}`);
  const roots = { ...spec.roots };
  if (spec.runnerArchive) {
    const archiveSha = sha256File(spec.runnerArchive);
    if (archiveSha !== spec.runnerArchiveSha256) fail(`runner archive hash ${archiveSha} differs from ${spec.runnerArchiveSha256}`);
    roots.archive = join(workDirectory, "runner-archive");
    await extractArchive(spec.runnerArchive, roots.archive);
  }

  const staging = join(workDirectory, "papers-tree");
  await exportTree(source, papersCommit, staging);
  const entries = readFrozenList(readFileSync(spec.frozenFiles, "utf8"));
  const placed = placeFrozenFiles({
    entries, placements: spec.placements, roots, treeDirectory: staging, prefix: spec.prefix, rules: spec.rules,
  });
  const added = spec.overlayDir ? copyOverlay(spec.overlayDir, staging, spec.prefix) : [];
  const mappingPath = `${spec.prefix}/evidence/frozen-to-public.json`;
  const mapping = buildMapping({
    frozen: {
      omegaCommit: papersCommit,
      omegaTree: baseTree,
      runnerArchiveSha256: spec.runnerArchiveSha256 ?? null,
      frozenFileListSha256: frozenListSha,
      frozenFiles: entries.length,
    },
    rules: spec.rules,
    totals: placed.totals,
    files: placed.files,
    added,
  });
  writeMapping(staging, mappingPath, mapping);

  initRepository(staging);
  const tree = stageAll(staging);
  if (spec.expectTree && tree !== spec.expectTree) fail(`papers tree ${tree} differs from the expected tree ${spec.expectTree}`);
  receipt.papers = {
    ref: spec.ref, baseCommit: papersCommit, baseTree, tag: spec.tag, tree,
    frozenFiles: entries.length, changedFiles: placed.files.filter((file) => !file.unchanged).length,
    replacements: placed.totals, added: added.map((file) => file.publicPath).concat(mappingPath),
  };

  if (runGates) {
    recordGate(receipt, { ...hygieneGate(staging, { gateScript: join(out, "scripts/check-repository-hygiene.mjs") }), name: "papers:repository-hygiene" });
    recordGate(receipt, { ...gitleaksGate(staging, { mode: "dir", config: join(out, ".gitleaks.toml") }), name: "papers:gitleaks-dir" });
    if (!skipTrufflehog) recordGate(receipt, { ...trufflehogGate(staging), name: "papers:trufflehog-verified" });
    const absent = [...spec.rules.map((rule) => rule.from), ...(spec.mustBeAbsent ?? [])];
    recordGate(receipt, { ...absentStringsGate(staging, absent), name: "papers:scrubbed-identifiers-absent" });
    requireGates(receipt, "papers tree");
    // Not a gate for this tree, by design: the papers tree is the cited research tree, so its root
    // docs are never edited, and they may predate the release line's disclosure policy. The result
    // is recorded (never in `gates`) so the receipt says what holds instead of a write-up recalling it.
    const policy = securityPolicyGate(staging, { gateScript: join(out, "scripts/check-security-policy.mjs") });
    receipt.papers.informational = [{
      ...policy,
      name: "papers:security-policy",
      gating: false,
      reason: `the tree's root docs (SECURITY.md, docs/public-docs/help/*) are frozen at ${papersCommit.slice(0, 12)} and never edited, so the tag stays the cited research tree; main's SECURITY.md is the policy the repository shows`,
    }];
  }

  const date = spec.date ?? committerDate(source, papersCommit);
  const commit = commitTree(staging, tree, { message: spec.message, date });
  setRef(staging, `refs/tags/${spec.tag}`, commit);
  fetchLocalRef(out, staging, `refs/tags/${spec.tag}`);
  Object.assign(receipt.papers, { commit, date });
  return { commit, tree };
}

export async function buildSnapshot(options) {
  const {
    source = process.cwd(), ref, out, branch = "main", message = DEFAULT_MESSAGE, date = null, expectTree = null,
    papers = null, runGates = true, skipTrufflehog = false,
  } = options;
  if (!ref) fail("--ref is required");
  if (!out) fail("--out is required");
  const receipt = { schemaVersion: 1, gates: [] };
  const workDirectory = mkdtempSync(join(tmpdir(), "omega-snapshot-work-"));
  try {
    await buildMain({ source, ref, out, branch, message, date, expectTree, runGates, skipTrufflehog, receipt });
    if (papers) await buildPapers({ source, spec: papers, out, workDirectory, runGates, skipTrufflehog, receipt });
    if (runGates) {
      recordGate(receipt, gitleaksGate(out, { mode: "git" }));
      recordGate(receipt, boundaryHistoryGate(out, branch));
      if (papers) recordGate(receipt, boundaryHistoryGate(out, `refs/tags/${papers.tag}`));
      requireGates(receipt, "repository");
    }
    const facts = repositoryFacts(out);
    receipt.facts = facts;
    const expectedCommits = papers ? 2 : 1;
    if (facts.commitCount !== expectedCommits || facts.roots.length !== expectedCommits) fail(`expected ${expectedCommits} root commit(s), found ${facts.commitCount}`);
    if (facts.remotes.length > 0) fail(`the snapshot has remotes: ${facts.remotes.join(", ")}`);
    if (facts.unreachable.length > 0) fail(`the snapshot has ${facts.unreachable.length} unreachable object(s)`);
    if (facts.status.length > 0) fail(`the snapshot working tree is not clean: ${facts.status.slice(0, 5).join("; ")}`);
    if (facts.identities.some((identity) => identity !== "Future AGI <oss@futureagi.com>")) fail(`unexpected identity: ${facts.identities.join(", ")}`);
    packAndVerify(out);
    return receipt;
  } catch (error) {
    if (error instanceof Error) error.receipt = receipt;
    throw error;
  } finally {
    removeDirectory(workDirectory);
  }
}

// Rebuilds into a scratch directory (without the gates, which cannot change a hash) and compares
// every ref. Equal refs mean equal commits, so equal trees, messages, dates and identities.
export async function checkReproducible(options, receipt) {
  const scratch = mkdtempSync(join(dirname(resolve(options.out)), `${basename(options.out)}.repro-`));
  try {
    const second = await buildSnapshot({ ...options, out: scratch, runGates: false });
    const first = receipt.facts.refs;
    const again = second.facts.refs;
    const same = JSON.stringify(first) === JSON.stringify(again);
    return { ok: same, first, again };
  } finally {
    removeDirectory(scratch);
  }
}

export function parseArgs(argv) {
  const options = { checkReproducible: false, skipTrufflehog: false };
  const valueFlags = new Map([
    ["--source", "source"], ["--ref", "ref"], ["--out", "out"], ["--branch", "branch"], ["--date", "date"],
    ["--expect-tree", "expectTree"], ["--message-file", "messageFile"], ["--papers", "papersSpec"], ["--receipt", "receipt"],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--check-reproducible") options.checkReproducible = true;
    else if (flag === "--skip-trufflehog") options.skipTrufflehog = true;
    else if (valueFlags.has(flag)) {
      if (argv[index + 1] === undefined) fail(`${flag} needs a value`);
      options[valueFlags.get(flag)] = argv[index + 1];
      index += 1;
    } else fail(`unknown argument ${flag}`);
  }
  return options;
}

async function runCli() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.messageFile) options.message = readFileSync(options.messageFile, "utf8");
    if (options.papersSpec) options.papers = loadPapersSpec(options.papersSpec);
    options.out = options.out ? resolve(options.out) : options.out;
    const receipt = await buildSnapshot(options);
    receipt.tools = {
      git: toolVersion("git", ["--version"]),
      gitleaks: toolVersion("gitleaks", ["version"]),
      python: pythonVersion(),
      trufflehog: options.skipTrufflehog ? "skipped" : toolVersion("trufflehog", ["--version"]),
      node: process.version,
    };
    if (options.checkReproducible) {
      receipt.reproducible = await checkReproducible(options, receipt);
      if (!receipt.reproducible.ok) fail("a second build produced different refs; the snapshot is not reproducible");
    }
    if (options.receipt) writeFileSync(options.receipt, `${JSON.stringify(receipt, null, 1)}\n`);
    for (const gate of receipt.gates) console.log(`${gate.ok ? "PASS" : "FAIL"} ${gate.name}: ${gate.detail.split("\n").pop()}`);
    for (const item of receipt.papers?.informational ?? []) {
      console.log(`INFO ${item.name} (not a gate for this tree; ${item.ok ? "passes" : "does not pass"}): ${item.detail.split("\n")[0]}`);
    }
    console.log(`main ${receipt.main.commit} tree ${receipt.main.tree} (from ${receipt.source.commit.slice(0, 12)})`);
    if (receipt.papers) console.log(`tag ${receipt.papers.tag} ${receipt.papers.commit} tree ${receipt.papers.tree}`);
    if (receipt.reproducible) console.log(`reproducible: ${receipt.reproducible.ok ? "yes, a second build gave identical refs" : "NO"}`);
  } catch (error) {
    const partial = error && typeof error === "object" ? error.receipt : null;
    const receiptPath = process.argv.includes("--receipt") ? process.argv[process.argv.indexOf("--receipt") + 1] : null;
    if (partial) {
      for (const gate of partial.gates) console.error(`${gate.ok ? "PASS" : "FAIL"} ${gate.name}: ${gate.detail.split("\n").pop()}`);
      if (receiptPath) writeFileSync(receiptPath, `${JSON.stringify({ ...partial, failed: String(error.message) }, null, 1)}\n`);
    }
    console.error(`build-snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();
