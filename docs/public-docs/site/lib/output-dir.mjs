/**
 * @module lib/output-dir
 *
 * The output directory is deleted before every build, so the build first proves that
 * deleting it cannot take anything else with it.
 */

import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";

/** An absolute path with symlinks resolved as far as it exists (`/var/x/new` → `/private/var/x/new`). */
function realish(value) {
  const tail = [];
  for (let head = value; ; head = path.dirname(head)) {
    try {
      return path.join(realpathSync(head), ...tail);
    } catch {
      if (path.dirname(head) === head) return value;
      tail.unshift(path.basename(head));
    }
  }
}

/** `child` is `parent` or inside it (both absolute). */
function isWithin(child, parent) {
  const relative = path.relative(realish(parent), realish(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Refuse an output directory whose deletion would take anything else with it: the
 * repository root or a directory above it, the docs tree or a directory inside it, a
 * file, or an existing non-empty directory that is not a previous build (every build
 * writes `.nojekyll`). `--out .` from the repository root used to delete the checkout.
 */
export function assertDisposableOutput(out, repoRoot, docsDir) {
  const refuse = (why) => {
    throw new Error(`refusing to use --out ${out}: ${why}. The output directory is deleted before each build; pick a new directory or a previous build's.`);
  };
  if (isWithin(repoRoot, out)) refuse("it contains the repository");
  if (isWithin(docsDir, out) || isWithin(out, docsDir)) refuse("it overlaps the docs sources");
  let entries;
  try {
    entries = readdirSync(out);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    refuse(error?.code === "ENOTDIR" ? "it is a file" : `it cannot be read (${error?.code ?? error})`);
  }
  if (entries.length > 0 && !entries.includes(".nojekyll")) refuse("it is not empty and holds no previous build (no .nojekyll)");
}
