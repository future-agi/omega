// Screen lines name files relative to the repository root, never by an absolute path: an absolute path shows a
// machine's volume and home directory names (a take once printed /Volumes/<volume>/... on its last frame).
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root (this file is examples/demos/rsi-journey/paths.ts). */
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
const trimmed = (path: string) => (path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path);
/** The roots a path is named under, longest first: the repository (named by nothing), $TMPDIR, ~ (and their real paths). */
function roots(): readonly (readonly [string, string])[] {
  const named: [string, string][] = [];
  for (const [root, name] of [[REPO_ROOT, ""], [tmpdir(), "$TMPDIR"], [homedir(), "~"]] as const) {
    for (const path of new Set([trimmed(root), trimmed(real(root))])) if (path.length > 1) named.push([path, name]);
  }
  return named.sort((a, b) => b[0].length - a[0].length);
}

/**
 * A path as a screen line names it: relative to the repository root. A path outside the repository (a scratch
 * fixture, record.sh's out-dir) is named under $TMPDIR/ or ~/, else by its file name alone: never absolute.
 */
export function shown(path: string): string {
  for (const [root, name] of roots()) {
    const rel = relative(root, path);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    if (name === "") return rel === "" ? "." : rel;
    return rel === "" ? name : `${name}/${rel}`;
  }
  return `${basename(path)} (outside the repository)`;
}

/**
 * A message for the screen (an error from a step, an omega CLI command's stderr): every absolute path in it under
 * the repository, $TMPDIR or ~ is named as shown() names it. Messages made elsewhere (product code, Node's fs
 * errors) can embed such paths; this keeps them off the screen.
 */
export function scrubPaths(message: string): string {
  let out = message;
  for (const [root, name] of roots()) {
    // The root at the start of a path (not inside a longer one: /var/tmp is not $TMPDIR), then a path separator, or
    // its end (a space, a quote, a sentence's last period).
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<![\\w.~/$-])${escaped}(?:(/)|(?![\\w-]|\\.\\w))`, "g"),
      (_match, slash: string | undefined) => (slash !== undefined ? (name === "" ? "" : `${name}/`) : name === "" ? "." : name));
  }
  return out;
}
