/**
 * Batched object reads for the product-boundary history gate (check-product-boundary-history.mjs).
 *
 * One `git cat-file --batch-check` gives every object's type and size, and one `git cat-file
 * --batch` per chunk of about 64 MiB reads the blobs (16,000 spawns took seven minutes on a loaded
 * host; the batch takes seconds).
 *
 * BOTH FAIL CLOSED. The content scan reads only the objects `--batch-check` typed as blobs, so a
 * batch-check that failed, or stopped early, would leave blobs unread, and the gate would print
 * CLEAN for a scan that never ran. Every requested object must come back typed, and every blob
 * must come back read, or these functions throw.
 */

import { spawnSync } from "node:child_process";

const BATCH_CHECK_FORMAT = "%(objectname) %(objecttype) %(objectsize)";
const CHUNK_BYTES = 64 * 1024 * 1024;

/** `sha -> { type, size }` for every sha. Only blobs and trees are expected (they are what has a path). */
export function objectInfo(cwd, shas) {
  const unique = [...new Set(shas)];
  const info = new Map();
  if (unique.length === 0) return info;
  const result = spawnSync("git", ["cat-file", `--batch-check=${BATCH_CHECK_FORMAT}`], {
    cwd,
    input: `${unique.join("\n")}\n`,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 512
  });
  if (result.error || result.status !== 0) {
    const cause = result.error ? result.error.message : `exit ${result.status}`;
    throw new Error(`git cat-file --batch-check failed (${cause}): ${String(result.stderr ?? "").trim()}`);
  }
  for (const line of String(result.stdout ?? "").split("\n")) {
    if (line === "") continue;
    const [sha, type, size] = line.split(" ");
    if (type === "missing") throw new Error(`object ${sha} is missing from the repository`);
    info.set(sha, { type, size: Number(size) });
  }
  for (const sha of unique) {
    const entry = info.get(sha);
    if (!entry) throw new Error(`git cat-file --batch-check gave no type for ${sha}; an object that was not read is not cleared`);
    if (entry.type !== "blob" && entry.type !== "tree") throw new Error(`${sha} is a ${entry.type}; only blobs and trees have a path`);
    if (entry.type === "blob" && !Number.isSafeInteger(entry.size)) throw new Error(`git cat-file --batch-check gave no size for blob ${sha}`);
  }
  return info;
}

/**
 * `sha -> ruleOf(bytes)` for every blob in `blobs`, read in chunks: the gate passes its matcher,
 * which returns every content rule the bytes fire. The bytes are decoded as UTF-8, the same as
 * reading each blob alone.
 */
export function scanBlobContents(cwd, blobs, info, ruleOf) {
  const rules = new Map();
  const queued = new Set();
  let chunk = [];
  let bytes = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    const result = spawnSync("git", ["cat-file", "--batch"], {
      cwd,
      input: `${chunk.join("\n")}\n`,
      maxBuffer: bytes + chunk.length * 128 + 1024 * 1024
    });
    if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
      throw new Error(`git cat-file --batch failed: ${result.error?.message ?? String(result.stderr ?? "").trim()}`);
    }
    const out = result.stdout;
    let offset = 0;
    for (const expected of chunk) {
      const newline = out.indexOf(10, offset);
      if (newline === -1) throw new Error(`git cat-file --batch ended before ${expected}`);
      const [sha, type, size] = out.subarray(offset, newline).toString("utf8").split(" ");
      if (sha !== expected || type !== "blob") throw new Error(`git cat-file --batch returned ${sha} ${type} for ${expected}`);
      const length = Number(size);
      if (newline + 1 + length > out.length) throw new Error(`git cat-file --batch cut ${expected} short`);
      rules.set(sha, ruleOf(out.subarray(newline + 1, newline + 1 + length).toString("utf8")));
      offset = newline + 1 + length + 1;
    }
    chunk = [];
    bytes = 0;
  };
  for (const blob of blobs) {
    if (queued.has(blob.sha)) continue;
    const entry = info.get(blob.sha);
    if (entry?.type !== "blob") throw new Error(`${blob.sha} (${blob.path}) was not typed as a blob; refusing to skip it`);
    queued.add(blob.sha);
    chunk.push(blob.sha);
    bytes += entry.size;
    if (bytes >= CHUNK_BYTES) flush();
  }
  flush();
  for (const blob of blobs) {
    if (!rules.has(blob.sha)) throw new Error(`${blob.sha} (${blob.path}) was never read`);
  }
  return rules;
}
