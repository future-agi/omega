/**
 * Changeset files: one Markdown file per change under `.changeset/`, in the format of the Changesets
 * tool (front matter of `"<package>": <bump>` lines), plus three body conventions Omega relies on:
 *
 *   1. The body's first paragraph starts with the changelog section it belongs to, one of
 *      CHANGESET_LABELS, then a colon: `Breaking: createOmega no longer accepts legacyTools.`
 *   2. A `Breaking` changeset has an `Upgrade:` paragraph saying what a user changes. A changeset
 *      bumps `major` exactly when it is labelled `Breaking`.
 *   3. `<!-- api-compatible: <package>[/<subpath>]#<Name>[.<member path>] - <reason> -->` records a
 *      reviewed decision that a changed declaration stays compatible (for example a parameter that
 *      became optional), so the API gate asks for a minor instead of a major for that item. The
 *      member path is the one the gate prints (lib/api-member-tree.mjs): `ThingOptions.retries`, a
 *      later literal's `Thing.(2).text`, a member's own literal's `Thing.run.text`, a static
 *      member's `Thing.(run:static)`, a call signature's `Thing.()`.
 *
 * Parsing never throws for a malformed file: problems are returned in `errors`, so the gate can
 * report every bad changeset at once.
 */

import path from "node:path";

/** The changelog sections a changeset may belong to (the CHANGELOG.md headings, plus Security). */
export const CHANGESET_LABELS = Object.freeze(["Breaking", "Added", "Changed", "Deprecated", "Fixed", "Security", "Docs"]);

/** The bumps a changeset may ask for. `none` is not one: a change that needs no release needs no changeset. */
export const CHANGESET_BUMPS = Object.freeze(["patch", "minor", "major"]);

export const CHANGESET_DIRECTORY = ".changeset";

const FILE_NAME = /^[a-z0-9][a-z0-9-]*\.md$/;
const FRONT_LINE = /^(?:"([^"]+)"|'([^']+)'|([@a-z0-9/._-]+))\s*:\s*([a-z]+)\s*$/;
// One segment of a member path: a name (a private `#name`, a quoted key such as `content-type`), a
// later literal `(2)`, a static member `(run:static)`, a call `()` or construct `new()` signature, an
// index signature `[index string]` or a computed key `[Symbol.iterator]`.
const SEGMENT = String.raw`(?:#?[A-Za-z_$][\w$-]*|\(\d+\)|\([A-Za-z_$][\w$]*:static\)|\(\)|new\(\)|\[[^\]\n]+\])`;
const COMPATIBLE = new RegExp(String.raw`<!--\s*api-compatible:\s*(@[a-z0-9-]+\/[a-z0-9-]+)((?:\/[a-z0-9./-]+)?)#([A-Za-z_$][\w$]*(?:\.${SEGMENT})*)\s*(?:-|--|—|:)\s*([\s\S]*?)-->`, "g");
const MIN_REASON_LENGTH = 10;

/** True for a file under `.changeset/` that holds a changeset (not the directory's README). */
export function isChangesetPath(relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  if (!normalized.startsWith(`${CHANGESET_DIRECTORY}/`)) return false;
  const rest = normalized.slice(CHANGESET_DIRECTORY.length + 1);
  return !rest.includes("/") && rest.endsWith(".md") && rest !== "README.md";
}

/**
 * Parse one changeset. `knownPackages` (a Set of workspace names), when given, makes a package the
 * release does not ship an error rather than a silent no-op.
 */
export function parseChangeset(text, { file = "<changeset>", knownPackages } = {}) {
  const errors = [];
  const result = { file, packages: {}, label: null, summary: "", upgrade: null, compatible: [], errors };
  const base = path.basename(file);
  if (file !== "<changeset>" && !FILE_NAME.test(base)) {
    errors.push(`${file}: the file name must be lower-case letters, digits and hyphens, ending in .md`);
  }
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") {
    errors.push(`${file}: a changeset starts with a "---" line, then one "\"<package>\": <bump>" line per package, then "---"`);
    return result;
  }
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close === -1) {
    errors.push(`${file}: the front matter has no closing "---" line`);
    return result;
  }
  for (const raw of lines.slice(1, close)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = FRONT_LINE.exec(line);
    if (!match) {
      errors.push(`${file}: cannot read front matter line ${JSON.stringify(line)}; write "\"@omega/core\": minor"`);
      continue;
    }
    const name = match[1] ?? match[2] ?? match[3];
    const bump = match[4];
    if (!CHANGESET_BUMPS.includes(bump)) errors.push(`${file}: ${name} asks for "${bump}"; a changeset bumps patch, minor or major`);
    else if (knownPackages && !knownPackages.has(name)) errors.push(`${file}: ${name} is not a package the release ships (${[...knownPackages].sort().join(", ")})`);
    else if (result.packages[name] !== undefined) errors.push(`${file}: ${name} is listed twice`);
    else result.packages[name] = bump;
  }
  if (Object.keys(result.packages).length === 0 && !errors.some((e) => e.includes("front matter line"))) {
    errors.push(`${file}: the front matter names no package`);
  }

  const body = lines.slice(close + 1).join("\n");
  const visible = body.replace(/<!--[\s\S]*?-->/g, "");
  const paragraphs = visible.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  const first = paragraphs[0] ?? "";
  const labelMatch = /^([A-Z][a-z]+):\s+(\S[\s\S]*)$/.exec(first);
  if (!labelMatch || !CHANGESET_LABELS.includes(labelMatch[1])) {
    errors.push(`${file}: the first paragraph must start with one of ${CHANGESET_LABELS.map((label) => `"${label}:"`).join(", ")} and say what changed`);
  } else {
    result.label = labelMatch[1];
    result.summary = labelMatch[2].trim();
  }
  const upgrade = paragraphs.find((paragraph) => /^Upgrade:\s+\S/.test(paragraph));
  if (upgrade) result.upgrade = upgrade.replace(/^Upgrade:\s+/, "").trim();

  const bumps = Object.values(result.packages);
  const major = bumps.includes("major");
  if (result.label === "Breaking" && !major) errors.push(`${file}: a Breaking changeset bumps major for at least one package`);
  if (major && result.label && result.label !== "Breaking") errors.push(`${file}: a major bump is a breaking change; label the changeset "Breaking:"`);
  if (result.label === "Breaking" && !result.upgrade) errors.push(`${file}: a Breaking changeset needs an "Upgrade:" paragraph that says what to change`);

  for (const match of body.matchAll(COMPATIBLE)) {
    const reason = match[4].trim();
    const entry = match[2] ? `.${match[2]}` : ".";
    const record = { package: match[1], entry, item: match[3], reason };
    if (reason.length < MIN_REASON_LENGTH) errors.push(`${file}: api-compatible ${match[1]}${match[2]}#${match[3]} needs a reason a reviewer can check`);
    else if (result.packages[match[1]] === undefined) errors.push(`${file}: api-compatible names ${match[1]}, which the front matter does not list`);
    else result.compatible.push(record);
  }
  return result;
}

/**
 * Every changeset file under `.changeset/` of `tree` (lib/tree.mjs: the working tree, or a commit),
 * parsed, in file-name order.
 */
export function readChangesets(tree, { knownPackages } = {}) {
  const files = tree.list(CHANGESET_DIRECTORY).filter(isChangesetPath).sort();
  return files.map((file) => parseChangeset(tree.read(file) ?? "", { file, knownPackages }));
}
