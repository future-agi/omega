/**
 * @module blocks/_repo-files
 *
 * Reading the repository at build time, for the directives that render files rather than
 * Markdown (`tree`, `diff-of`). A helper; the leading `_` keeps it out of the block registry.
 *
 * The repository root is `options.repoRoot` when the build passes one (renderMarkdown's
 * options), else the checkout this builder lives in, which is what the site build uses
 * unless `--repo-root` names another tree.
 *
 * Paths are repo-relative with `/` separators. A path that is absolute or climbs out of
 * the root is refused, so a page can never read outside the repository.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout the builder lives in: docs/public-docs/site/blocks → the repository root. */
export const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

export const repoRootOf = (options = {}) => options.repoRoot ?? DEFAULT_REPO_ROOT;

/** A clean repo-relative path, or null when `relative` is absolute or leaves the root. */
export function cleanPath(relative) {
  if (typeof relative !== "string" || relative === "" || relative.startsWith("/") || /^[a-z]:/i.test(relative)) return null;
  const normal = path.posix.normalize(relative).replace(/\/+$/, "");
  return normal === ".." || normal.startsWith("../") || normal === "." ? null : normal;
}

/** What is at a repo-relative path: "file", "dir" or null. */
export function kindOf(root, relative) {
  try {
    const stat = statSync(path.join(root, ...relative.split("/")));
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

export const readRepoFile = (root, relative) => readFileSync(path.join(root, ...relative.split("/")), "utf8");

/** Files git would publish under `dir` (tracked, or new and not ignored); null outside a git checkout. */
function gitFiles(root, dir) {
  try {
    const run = (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    if (realpathSync(run(["rev-parse", "--show-toplevel"]).trim()) !== realpathSync(root)) return null;
    return run(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", dir]).split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

function walk(root, dir) {
  const files = [];
  for (const entry of readdirSync(path.join(root, ...dir.split("/")), { withFileTypes: true })) {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walk(root, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

/**
 * The files under a repo-relative directory, as paths relative to that directory, sorted.
 * In a git checkout these are the files git would publish (a file git ignores never shows);
 * elsewhere (a fixture tree), every file on disk.
 */
export function listFiles(root, dir) {
  const files = gitFiles(root, dir) ?? walk(root, dir);
  // git lists a deleted-but-tracked file too; only what exists on disk is shown.
  return files
    .filter((file) => kindOf(root, file) === "file")
    .map((file) => file.slice(dir.length + 1))
    .sort();
}
