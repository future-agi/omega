// Places a frozen research bundle into a snapshot tree, applies literal scrub rules, and writes a
// mapping from every frozen file to its public file.
//
// The inputs are a frozen file list (`<sha256>  <path>` lines, as `shasum -a 256` prints them), the
// archive and directories those paths live in, and a rules file. The rules file names the internal
// identifiers being replaced, so it stays outside the tree; the mapping records each rule only by
// the SHA-256 of its `from` string, its replacement and its reason. An auditor holding the frozen
// bundle can check every public file against it, and a reader without it learns nothing private.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(path) {
  return sha256(readFileSync(path));
}

export function readFrozenList(text) {
  const entries = [];
  for (const [index, raw] of String(text).split("\n").entries()) {
    const line = raw.trimEnd();
    if (line === "") continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) throw new Error(`frozen list line ${index + 1} is not "<sha256>  <path>"`);
    if (match[2].startsWith("/") || match[2].split("/").includes("..")) throw new Error(`frozen path ${match[2]} is not relative`);
    entries.push({ sha256: match[1], path: match[2] });
  }
  if (entries.length === 0) throw new Error("frozen list is empty");
  return entries;
}

export function validateRules(rules) {
  if (!Array.isArray(rules)) throw new Error("rules must be an array");
  const ids = new Set();
  for (const rule of rules) {
    if (typeof rule.id !== "string" || !/^[A-Za-z0-9-]+$/.test(rule.id)) throw new Error("each rule needs an id of letters, digits and dashes");
    if (ids.has(rule.id)) throw new Error(`duplicate rule id ${rule.id}`);
    ids.add(rule.id);
    if (typeof rule.from !== "string" || rule.from.length < 3) throw new Error(`rule ${rule.id} needs a from string of at least 3 characters`);
    if (typeof rule.to !== "string") throw new Error(`rule ${rule.id} needs a to string`);
    if (rule.to.includes(rule.from)) throw new Error(`rule ${rule.id} would reintroduce its own from string`);
    if (typeof rule.reason !== "string" || rule.reason.trim() === "") throw new Error(`rule ${rule.id} needs a reason`);
  }
  return rules;
}

function isText(bytes) {
  return !bytes.includes(0);
}

// Applies the rules in order, line by line, and returns the new text, the count per rule and a
// line diff in which each removed identifier is shown as its rule token, never as itself.
export function scrubText(text, rules) {
  const counts = Object.fromEntries(rules.map((rule) => [rule.id, 0]));
  const changes = [];
  const lines = text.split("\n");
  const output = lines.map((line, index) => {
    let next = line;
    let tokenized = line;
    for (const rule of rules) {
      const occurrences = next.split(rule.from).length - 1;
      if (occurrences === 0) continue;
      counts[rule.id] += occurrences;
      next = next.split(rule.from).join(rule.to);
      tokenized = tokenized.split(rule.from).join(`\u27e8${rule.id}\u27e9`);
    }
    if (next !== line) changes.push({ line: index + 1, before: tokenized, after: next });
    return next;
  });
  return { text: output.join("\n"), counts, changes };
}

export function extractArchive(archive, directory) {
  mkdirSync(directory, { recursive: true });
  return new Promise((resolvePromise, reject) => {
    const zstd = spawn("zstd", ["-dc", "--", archive], { stdio: ["ignore", "pipe", "pipe"] });
    const tar = spawn("tar", ["-xf", "-", "-C", directory], { stdio: ["pipe", "ignore", "pipe"] });
    let errors = "";
    zstd.stderr.on("data", (chunk) => { errors += chunk; });
    tar.stderr.on("data", (chunk) => { errors += chunk; });
    zstd.stdout.pipe(tar.stdin);
    let pending = 2;
    let failed = false;
    const done = (name, code) => {
      if (code !== 0 && !failed) {
        failed = true;
        reject(new Error(`${name} exited ${String(code)}: ${errors.trim()}`));
      }
      pending -= 1;
      if (pending === 0 && !failed) resolvePromise();
    };
    zstd.on("error", reject);
    tar.on("error", reject);
    zstd.on("close", (code) => done("zstd", code));
    tar.on("close", (code) => done("tar", code));
  });
}

function placementFor(path, placements) {
  const matches = placements.filter((placement) => path.startsWith(placement.frozenPrefix));
  if (matches.length !== 1) throw new Error(`frozen path ${path} matches ${matches.length} placements; it must match exactly one`);
  return matches[0];
}

// Copies every frozen file into `<treeDirectory>/<prefix>/`, verifying each against its frozen hash
// first. `roots` maps a placement's `source` to the directory its files are read from.
export function placeFrozenFiles({ entries, placements, roots, treeDirectory, prefix, rules }) {
  validateRules(rules);
  const files = [];
  const totals = Object.fromEntries(rules.map((rule) => [rule.id, 0]));
  for (const entry of entries) {
    const placement = placementFor(entry.path, placements);
    const root = roots[placement.source];
    if (!root) throw new Error(`no root for source ${placement.source}`);
    const rest = entry.path.slice(placement.frozenPrefix.length);
    const sourcePath = placement.flatten ? join(root, rest.split("/").pop()) : join(root, entry.path);
    const bytes = readFileSync(sourcePath);
    const actual = sha256(bytes);
    if (actual !== entry.sha256) throw new Error(`${entry.path} does not match its frozen hash (${actual.slice(0, 12)} != ${entry.sha256.slice(0, 12)})`);
    const publicPath = `${prefix}/${placement.publicPrefix}${rest}`;
    const target = join(treeDirectory, publicPath);
    mkdirSync(dirname(target), { recursive: true });
    let output = bytes;
    let counts = {};
    let changes = [];
    if (isText(bytes)) {
      const scrubbed = scrubText(bytes.toString("utf8"), rules);
      output = Buffer.from(scrubbed.text, "utf8");
      counts = Object.fromEntries(Object.entries(scrubbed.counts).filter(([, count]) => count > 0));
      changes = scrubbed.changes;
      for (const [id, count] of Object.entries(scrubbed.counts)) totals[id] += count;
    }
    writeFileSync(target, output);
    chmodSync(target, statSync(sourcePath).mode & 0o111 ? 0o755 : 0o644);
    files.push({
      frozenPath: entry.path,
      frozenSha256: entry.sha256,
      publicPath,
      publicSha256: sha256(output),
      unchanged: actual === sha256(output),
      replacements: counts,
      changes,
    });
  }
  return { files, totals };
}

function listRegularFiles(directory) {
  const out = [];
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) throw new Error(`overlay ${path} is a symlink; copy real files only`);
    if (stats.isDirectory()) out.push(...listRegularFiles(path));
    else if (stats.isFile()) out.push(path);
  }
  return out;
}

// Copies hand-written files (README, manifest, notices) under the prefix, byte for byte.
export function copyOverlay(overlayDirectory, treeDirectory, prefix) {
  const added = [];
  for (const source of listRegularFiles(overlayDirectory)) {
    const publicPath = `${prefix}/${relative(overlayDirectory, source).split("\\").join("/")}`;
    const target = join(treeDirectory, publicPath);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, 0o644);
    added.push({ publicPath, sha256: sha256File(target) });
  }
  return added;
}

export function buildMapping({ frozen, rules, totals, files, added }) {
  return {
    schemaVersion: 1,
    description: "Every frozen file of the pre-registered run, the public file it became, and the identifier replacements between them. A rule is identified by the SHA-256 of the string it replaced, never by the string.",
    frozen,
    scrub: rules.map((rule) => ({
      id: rule.id,
      fromSha256: sha256(Buffer.from(rule.from, "utf8")),
      to: rule.to,
      reason: rule.reason,
      occurrences: totals[rule.id] ?? 0,
    })),
    files: files.map(({ changes, ...file }) => ({ ...file, changes })),
    added,
  };
}

export function writeMapping(treeDirectory, publicPath, mapping) {
  const target = join(treeDirectory, publicPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(mapping, null, 1)}\n`);
  chmodSync(target, 0o644);
  return sha256File(target);
}
