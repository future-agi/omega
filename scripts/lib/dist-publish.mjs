/**
 * PUBLISHING A BUILD WITHOUT EVER TAKING A MODULE AWAY (OMEGA-QA-022 / QA-0147).
 *
 * Every package built as `clean-package-dist && tsc`, which is `rmSync(dist)` followed by seconds of
 * compilation. For that whole window `<pkg>/dist` is missing or half-deleted, and any process that
 * imports it dies with `ERR_MODULE_NOT_FOUND`. It is not hypothetical: `packages/cli`'s own `test`
 * script starts with `pnpm --filter @omega/core build`, so every CLI suite run deletes
 * `packages/core/dist` underneath whatever else is reading it, and `@omega/bench` importing
 * `@omega/core/dist/index.js` is the crash the defect names.
 *
 * The fix is to compile into a staging directory and then PUBLISH it — but not by swapping the
 * directory. A directory swap is two renames (`dist` → `dist.old`, staging → `dist`) and between
 * them `dist` does not exist; the window shrinks from seconds to microseconds, but it is still a
 * window, and a window is what this defect is.
 *
 * So publishing renames each staged FILE over its counterpart instead. `rename(2)` on one path is
 * atomic on a POSIX filesystem: a reader opening `dist/index.js` at any instant gets the whole old
 * file or the whole new one, and never an ENOENT. A module present in both builds is therefore never
 * absent for any interval at all. Only files the new build no longer produces are removed, and they
 * are removed last — a reader that wanted one of those was running against a build where it existed,
 * which is version skew, not a phantom.
 *
 * Staging lives INSIDE the package root so every rename stays on one filesystem. Across devices
 * `rename` is not a rename, it is a copy, and the atomicity this module exists for would be gone.
 *
 * One concern per file: this module publishes a staged tree. `build-package-dist.mjs` decides what
 * to compile and where; `clean-package-dist.mjs` still owns plain removal.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync
} from "node:fs";
import path from "node:path";

/** Errors that mean "someone is touching this path right now", not "this is broken". */
const TRANSIENT_CODES = new Set(["ENOTEMPTY", "EBUSY", "EPERM", "EACCES", "EEXIST", "ENOTDIR"]);

/** Attempts and backoff for a transient filesystem error. Short: contention here is milliseconds. */
const RETRY_ATTEMPTS = 12;
const RETRY_BASE_MS = 15;

/** Block for `ms` without a timer — these run inside a synchronous build step. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `operation`, retrying while the filesystem reports transient contention. A non-transient error
 * is rethrown immediately: this exists to outlast a concurrent reader, not to paper over a bug.
 */
export function withFilesystemRetry(operation, describe) {
  let lastError;
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : undefined;
      if (!TRANSIENT_CODES.has(code)) throw error;
      lastError = error;
      sleepSync(RETRY_BASE_MS * (attempt + 1));
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`${describe} did not settle after ${RETRY_ATTEMPTS} attempts: ${detail}`);
}

/** Every file under `root`, as paths relative to it. Directories are implied by their files. */
export function listFilesRelative(root) {
  const out = [];
  const walk = (absolute, relative) => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const childAbsolute = path.join(absolute, entry.name);
      const childRelative = relative === "" ? entry.name : path.join(relative, entry.name);
      if (entry.isDirectory()) walk(childAbsolute, childRelative);
      else out.push(childRelative);
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

/** Remove every directory under `root` that no longer holds anything, deepest first. */
function pruneEmptyDirectories(root) {
  if (!existsSync(root)) return;
  const directories = [];
  const walk = (absolute) => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(absolute, entry.name);
      walk(child);
      directories.push(child);
    }
  };
  walk(root);
  for (const directory of directories.reverse()) {
    try {
      rmdirSync(directory);
    } catch {
      // Not empty, or someone is reading it. Either way it stays, which is the safe outcome.
    }
  }
}

/**
 * Move one staged file onto its published path. The target's parent is created first, and a target
 * of the wrong KIND (a directory where the build now wants a file) is removed, because `rename`
 * refuses that pairing. Everything else is a single atomic rename.
 */
function publishOneFile(stagedPath, publishedPath) {
  mkdirSync(path.dirname(publishedPath), { recursive: true });
  if (existsSync(publishedPath) && lstatSync(publishedPath).isDirectory()) {
    withFilesystemRetry(
      () => rmSync(publishedPath, { recursive: true, force: true }),
      `replacing directory ${publishedPath}`
    );
  }
  withFilesystemRetry(() => renameSync(stagedPath, publishedPath), `publishing ${publishedPath}`);
}

/**
 * Publish `stagingDir` as `distDir`.
 *
 * Order is the whole point:
 *  1. every staged file is renamed into place, so nothing the new build produces is ever missing;
 *  2. only then are files the new build does NOT produce removed;
 *  3. emptied directories are pruned, and the staging tree is dropped.
 *
 * Returns what it did, so a caller can report it and a test can assert on it.
 */
export function publishStagedDist({ stagingDir, distDir }) {
  if (!existsSync(stagingDir)) {
    throw new Error(`Nothing to publish: ${stagingDir} does not exist.`);
  }
  const staged = listFilesRelative(stagingDir);
  if (staged.length === 0) {
    throw new Error(`Refusing to publish an empty build from ${stagingDir}.`);
  }

  const previous = new Set(listFilesRelative(distDir));
  mkdirSync(distDir, { recursive: true });

  for (const relative of staged) {
    publishOneFile(path.join(stagingDir, relative), path.join(distDir, relative));
  }

  const produced = new Set(staged);
  const removed = [...previous].filter((relative) => !produced.has(relative));
  for (const relative of removed) {
    withFilesystemRetry(
      () => rmSync(path.join(distDir, relative), { force: true }),
      `removing stale ${relative}`
    );
  }

  pruneEmptyDirectories(distDir);
  withFilesystemRetry(
    () => rmSync(stagingDir, { recursive: true, force: true }),
    `removing staging ${stagingDir}`
  );

  return { published: staged.length, removed: removed.length, staleFiles: removed };
}
