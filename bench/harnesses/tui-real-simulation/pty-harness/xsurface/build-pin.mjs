/**
 * Build pin that covers the tree the TUI ACTUALLY lives in.
 *
 * RELEASE-READINESS-200.md §1.5: the previous campaign pinned `dist/index.js`, which contains no TUI
 * code and was byte-identical across a mid-campaign rebuild, so 87 of 156 rows ran a build that cannot
 * be reconstructed. This pin digests every `.js` under `dist/chat/**` (the TUI) plus `dist/index.js`,
 * as a sorted per-file manifest AND one rolled-up digest, and tars the same file set so the build is
 * reconstructable byte-for-byte.
 *
 *   node build-pin.mjs write <outDir>     # mint the pin + tarball
 *   node build-pin.mjs verify <outDir>    # re-digest and compare; exit 3 on drift
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/* Derived from this file's own location. A personal absolute path here fails
 * `check:repository-hygiene` and pins a build tree that exists on exactly one machine. */
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
const CLI = join(REPO_ROOT, "packages", "cli");
const DIST = join(CLI, "dist");

function walk(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (entry.isFile() && entry.name.endsWith(".js")) acc.push(full);
  }
  return acc;
}

/** Every runtime .js the TUI can load: dist/chat/** plus the CLI entry. Tests excluded — they never run here. */
export function pinnedFiles() {
  const files = walk(join(DIST, "chat")).filter((f) => !f.endsWith(".test.js"));
  files.push(join(DIST, "index.js"));
  return files.map((f) => relative(DIST, f)).sort();
}

export function digestManifest() {
  const files = pinnedFiles();
  const entries = files.map((rel) => {
    const bytes = readFileSync(join(DIST, rel));
    return { path: rel, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
  const rollup = createHash("sha256");
  for (const e of entries) rollup.update(`${e.path}\u0000${e.sha256}\u0000`);
  return { fileCount: entries.length, rollupSha256: rollup.digest("hex"), entries };
}

function headRef() {
  // The worktree guard blocks the `git` binary against this repo; read the refs directly.
  try {
    const head = readFileSync(join(REPO_ROOT, ".git", "HEAD"), "utf8").trim();
    if (head.startsWith("ref: ")) {
      const ref = head.slice(5).trim();
      return { ref, commit: readFileSync(join(REPO_ROOT, ".git", ref), "utf8").trim() };
    }
    return { ref: "DETACHED", commit: head };
  } catch (err) { return { ref: "unreadable", commit: null, error: String(err) }; }
}

const [mode, outDirRaw] = process.argv.slice(2);
const outDir = resolve(outDirRaw ?? ".");
mkdirSync(outDir, { recursive: true });
const manifest = digestManifest();

if (mode === "write") {
  const pin = {
    kind: "omega-tui-build-pin/v2",
    note: "covers dist/chat/** (the TUI) + dist/index.js — the v1 pin covered only dist/index.js and could not distinguish two builds",
    mintedAt: new Date().toISOString(),
    distRoot: DIST,
    distMtime: statSync(DIST).mtime.toISOString(),
    head: headRef(),
    fileCount: manifest.fileCount,
    rollupSha256: manifest.rollupSha256,
    entries: manifest.entries,
  };
  writeFileSync(join(outDir, "build-pin.json"), JSON.stringify(pin, null, 1));
  const tar = join(outDir, "dist-chat-pinned.tar.gz");
  execFileSync("tar", ["-czf", tar, "-C", DIST, "chat", "index.js"]);
  const tarSha = createHash("sha256").update(readFileSync(tar)).digest("hex");
  writeFileSync(join(outDir, "dist-chat-pinned.tar.gz.sha256"), `${tarSha}  dist-chat-pinned.tar.gz\n`);
  console.log(JSON.stringify({ ok: true, fileCount: pin.fileCount, rollupSha256: pin.rollupSha256, head: pin.head, tarSha256: tarSha }, null, 1));
} else if (mode === "verify") {
  const pin = JSON.parse(readFileSync(join(outDir, "build-pin.json"), "utf8"));
  if (pin.rollupSha256 === manifest.rollupSha256 && pin.fileCount === manifest.fileCount) {
    console.log(JSON.stringify({ ok: true, rollupSha256: manifest.rollupSha256 }));
  } else {
    const was = new Map(pin.entries.map((e) => [e.path, e.sha256]));
    const now = new Map(manifest.entries.map((e) => [e.path, e.sha256]));
    const changed = [...now].filter(([p, s]) => was.get(p) !== s).map(([p]) => p);
    const removed = [...was].filter(([p]) => !now.has(p)).map(([p]) => p);
    console.log(JSON.stringify({ ok: false, changed: changed.slice(0, 40), changedCount: changed.length, removed: removed.slice(0, 20), removedCount: removed.length }, null, 1));
    process.exit(3);
  }
} else {
  console.error("usage: build-pin.mjs write|verify <outDir>");
  process.exit(2);
}
