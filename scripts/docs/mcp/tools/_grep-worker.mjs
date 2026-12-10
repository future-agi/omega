/**
 * @module docs-mcp/tools/_grep-worker
 *
 * The scan behind `grep_docs`, run in a worker thread so the server can stop a pattern that
 * backtracks without end (a caller-supplied regular expression cannot be interrupted any other
 * way). Reads the twins in order, stops at `maxBytes` read or `maxMatches` matches, cuts a long
 * matching line to a window around its first match, and posts
 * `{ matches, scannedBytes, scannedPages, stoppedAt }` back. Not a tool: the `_` keeps it out
 * of discovery.
 *
 * Its realm has built-in prototypes of its own, which the server's freeze does not reach: it freezes them first, before
 * it reads the caller's pattern (harden-realm.mjs; P-POLL ruling 57 (3)).
 */

import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { hardenRealm } from "../harden-realm.mjs";

hardenRealm();
const { files, pattern, flags, context, maxMatches, maxBytes, maxLineChars } = workerData;
const regex = new RegExp(pattern, flags);
const clip = (line) => (line.length > maxLineChars ? `${line.slice(0, maxLineChars)}…` : line);
/** A long matching line, cut to a window that keeps the match in view. */
const around = (line, at) => {
  if (line.length <= maxLineChars) return line;
  const start = Math.max(0, Math.min(at - 80, line.length - maxLineChars));
  return `${start > 0 ? "…" : ""}${line.slice(start, start + maxLineChars)}${start + maxLineChars < line.length ? "…" : ""}`;
};
const matches = [];
let scannedBytes = 0;
let scannedPages = 0;
let stoppedAt = null;

for (const { slug, file, bytes } of files) {
  if (scannedBytes + bytes > maxBytes) {
    stoppedAt = "bytes";
    break;
  }
  scannedBytes += bytes;
  scannedPages += 1;
  const lines = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    regex.lastIndex = 0;
    const found = regex.exec(lines[index]);
    if (!found) continue;
    matches.push({
      page: slug,
      line: index + 1,
      text: around(lines[index], found.index),
      before: lines.slice(Math.max(0, index - context), index).map(clip),
      after: lines.slice(index + 1, index + 1 + context).map(clip)
    });
    if (matches.length >= maxMatches) {
      stoppedAt = "matches";
      break;
    }
  }
  if (stoppedAt) break;
}

parentPort.postMessage({ matches, scannedBytes, scannedPages, stoppedAt });
