import { createHash } from "node:crypto";

/**
 * Per-file CONTENT digests for a stored unified diff.
 *
 * A patch comparison built from file-level statistics — same path, same
 * insertion and deletion counts, same change kind — cannot tell two competing
 * worker patches apart when they add DIFFERENT text. That is not a rounding
 * error in a review tool: it is a reviewer's equality check answering "these are
 * identical" about two patches that are not, so this module supplies the missing
 * authority, the diff body itself.
 *
 * The digest is deliberately narrow. It covers the hunk lines only — the `@@`
 * headers and the +/-/context lines that follow them — so it is:
 *
 *   - INDEX-INSENSITIVE: `index df967b9..20f2c67` names blob ids of the base
 *     the patch was taken against, not the change; two captures of the same
 *     edit from different bases must still compare equal.
 *   - PATH- AND RENAME-INSENSITIVE: the `--- a/x` / `+++ b/y` echoes are dropped
 *     because the comparison already keys by path and compares `previousPath`
 *     and `changeKind` separately. The digest answers one question only: is the
 *     TEXT the same.
 *
 * A section with no `@@` hunk (a binary file, a mode-only change, a body the
 * capture truncated or omitted) yields NO digest. Absence is reported, never
 * guessed: a caller that cannot obtain a digest must treat that file's content
 * as unverified rather than assume equality.
 */

/** Digests keyed by post-image path, plus the paths whose content could not be digested. */
export interface PatchContentDigestIndex {
  /** sha256 of the normalized hunk text, keyed by the file's post-image path. */
  readonly digests: ReadonlyMap<string, string>;
  /** Paths that appeared in the diff but carried no comparable hunk body. */
  readonly undigestedPaths: readonly string[];
}

export interface IndexPatchContentDigestsOptions {
  /**
   * The capture truncated this diff. The LAST section then ends mid-hunk, so its
   * digest describes a prefix rather than the change: two patches truncated at
   * the same byte with identical prefixes and divergent tails would otherwise
   * digest as equal. That section is reported undigested instead.
   */
  readonly truncated?: boolean;
}

/**
 * Index the per-file content digests of a unified diff.
 *
 * Handles `git diff` output (sections opened by `diff --git a/x b/y`) and plain
 * unified diffs (sections opened by a `--- ` header). An empty or absent diff
 * yields an empty index, which is honest: nothing could be verified.
 */
export function indexPatchContentDigests(
  diff: string | undefined,
  options: IndexPatchContentDigestsOptions = {}
): PatchContentDigestIndex {
  const digests = new Map<string, string>();
  const undigestedPaths: string[] = [];
  if (diff === undefined || diff.length === 0) {
    return { digests, undigestedPaths };
  }
  const sections = splitUnifiedDiffSections(diff);
  const truncatedSection = options.truncated === true ? sections[sections.length - 1] : undefined;
  for (const section of sections) {
    const path = sectionPath(section);
    if (path === undefined) {
      continue;
    }
    const digest = section === truncatedSection ? undefined : sectionContentDigest(section);
    if (digest === undefined) {
      if (!undigestedPaths.includes(path)) {
        undigestedPaths.push(path);
      }
      continue;
    }
    // A path appearing twice in one diff (a combined diff, a hand-concatenated
    // capture) folds both bodies into one digest instead of letting the last
    // section silently win.
    const existing = digests.get(path);
    digests.set(path, existing === undefined ? digest : sha256(`${existing}\n${digest}`));
  }
  return { digests, undigestedPaths };
}

/** The verdict for ONE path's content across two captures. */
export type PatchContentComparison = "same" | "different" | "unverified";

/**
 * Compare one path's content across two digest indexes. `unverified` is returned
 * whenever either side lacks a digest — the fail-closed answer, because "we could
 * not look" must never be reported as "they match".
 */
export function comparePatchContentDigests(
  base: PatchContentDigestIndex,
  candidate: PatchContentDigestIndex,
  path: string
): PatchContentComparison {
  const baseDigest = base.digests.get(path);
  const candidateDigest = candidate.digests.get(path);
  if (baseDigest === undefined || candidateDigest === undefined) {
    return "unverified";
  }
  return baseDigest === candidateDigest ? "same" : "different";
}

// --- internals ---

function splitUnifiedDiffSections(diff: string): string[][] {
  const lines = diff.split("\n").map((line) => line.replace(/\r$/, ""));
  const usesGitHeaders = lines.some((line) => line.startsWith("diff --git "));
  const sections: string[][] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    const opensSection = usesGitHeaders
      ? line.startsWith("diff --git ")
      : line.startsWith("--- ") && (current === undefined || current.some((entry) => entry.startsWith("+++ ")));
    if (opensSection) {
      current = [line];
      sections.push(current);
      continue;
    }
    current?.push(line);
  }
  return sections;
}

/**
 * The path a diff section describes, preferring the post-image (`+++ b/x`) so a
 * rename is keyed the way the capture's own file list keys it. Falls back to the
 * pre-image for a deletion, then to the `diff --git` header.
 */
function sectionPath(section: readonly string[]): string | undefined {
  const post = headerPath(section, "+++ ");
  if (post !== undefined) {
    return post;
  }
  const pre = headerPath(section, "--- ");
  if (pre !== undefined) {
    return pre;
  }
  const header = section[0];
  return header !== undefined && header.startsWith("diff --git ")
    ? gitHeaderPath(header.slice("diff --git ".length))
    : undefined;
}

function headerPath(section: readonly string[], prefix: string): string | undefined {
  for (const line of section) {
    if (!line.startsWith(prefix)) {
      continue;
    }
    const raw = line.slice(prefix.length).split("\t")[0]!.trim();
    if (raw === "/dev/null") {
      return undefined;
    }
    return stripDiffPathPrefix(unquoteDiffPath(raw));
  }
  return undefined;
}

/** `a/x b/x` (or the quoted form) → the post-image path. */
function gitHeaderPath(rest: string): string | undefined {
  const quoted = rest.match(/^"(?:[^"\\]|\\.)*"\s+"((?:[^"\\]|\\.)*)"$/);
  if (quoted?.[1] !== undefined) {
    return stripDiffPathPrefix(unquoteDiffPath(`"${quoted[1]}"`));
  }
  const halves = rest.split(" b/");
  const post = halves.length > 1 ? `b/${halves.slice(1).join(" b/")}` : undefined;
  return post === undefined ? undefined : stripDiffPathPrefix(post.trim());
}

function stripDiffPathPrefix(value: string): string {
  return /^[ab]\//.test(value) ? value.slice(2) : value;
}

function unquoteDiffPath(value: string): string {
  if (!value.startsWith("\"") || !value.endsWith("\"") || value.length < 2) {
    return value;
  }
  return value
    .slice(1, -1)
    .replace(/\\([\\"nrt])/g, (_match, escape: string) =>
      escape === "n" ? "\n" : escape === "r" ? "\r" : escape === "t" ? "\t" : escape);
}

/**
 * sha256 over the section's hunk lines. Returns undefined when the section has no
 * `@@` hunk at all (binary, mode-only, or a body the capture did not retain).
 */
function sectionContentDigest(section: readonly string[]): string | undefined {
  const start = section.findIndex((line) => line.startsWith("@@"));
  if (start < 0) {
    return undefined;
  }
  const body = section.slice(start).filter((line, index) => !(index > 0 && line.length === 0));
  return sha256(body.join("\n"));
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
