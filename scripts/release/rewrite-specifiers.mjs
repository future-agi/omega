// Rewrite @omega/* module specifiers in built JavaScript and declaration files to their published names.
//
// Only real module specifiers change: static imports, `export ... from`, dynamic `import()`, type-level
// `import("...")`, `require()` and ambient `declare module` names. They are found with TypeScript's own
// scanner (`ts.preProcessFile`), which skips comments, strings and regular-expression literals, so a
// doc comment that says `import { x } from "@omega/server"` or a provenance label such as
// "@omega/cli/chat/memory-tools" is left alone and only counted. A specifier for an @omega package that
// is not shipped stops the staging: a published file must never import a name a third party holds.

import { createRequire } from "node:module";
import path from "node:path";
import { REPO_ROOT, mapSpecifier } from "./coordinates.mjs";

export const SOURCE_EXTENSIONS = Object.freeze([".js", ".mjs", ".cjs", ".d.ts", ".d.mts", ".d.cts"]);

/** Properties whose value is install guidance: the package a reader should install or import. */
export const GUIDANCE_KEYS = new Set(["packageHint", "packageName", "installName", "installPackage", "npmPackage", "pypiPackage", "package"]);

let typescript;
/** TypeScript from the repository's own devDependencies (never a global install). */
export function loadTypeScript(repoRoot = REPO_ROOT) {
  if (typescript === undefined) {
    typescript = createRequire(path.join(repoRoot, "package.json"))("typescript");
  }
  return typescript;
}

export function isSourceFile(file) {
  return SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension));
}

/** Every module specifier in `text`, with the offset of its first character (after the quote). */
export function moduleSpecifiers(text, ts = loadTypeScript()) {
  const info = ts.preProcessFile(text, true, true);
  const found = [];
  for (const reference of info.importedFiles) {
    const quote = text[reference.pos];
    const start = quote === '"' || quote === "'" || quote === "`" ? reference.pos + 1 : reference.pos;
    if (text.slice(start, start + reference.fileName.length) !== reference.fileName) {
      throw new Error(`could not locate the specifier ${reference.fileName} at offset ${reference.pos}`);
    }
    found.push({ specifier: reference.fileName, start, kind: "import" });
  }
  // `declare module "x"` names are reported without positions; locate each one exactly.
  for (const name of info.ambientExternalModules ?? []) {
    const pattern = new RegExp(`declare\\s+module\\s+(["'])${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\1`, "g");
    for (const match of text.matchAll(pattern)) {
      found.push({ specifier: name, start: match.index + match[0].indexOf(name), kind: "ambient" });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

const MENTION = /@omega\/([a-z0-9][a-z0-9-]*)((?:\/[A-Za-z0-9._-]+)*)/g;

/** The label a published file uses for an Omega package that is not published: not an installable npm name. */
export function internalLabel(shortName) {
  return `omega-internal:${shortName}`;
}

/** `@omega/core/testing` -> the published name; an unshipped package -> its internal label. */
export function publishedMention(dist, mention) {
  const match = /^@omega\/([a-z0-9][a-z0-9-]*)((?:\/[A-Za-z0-9._-]+)*)$/.exec(mention);
  if (!match) return mention;
  try {
    return mapSpecifier(dist, mention);
  } catch {
    return `${internalLabel(match[1])}${match[2]}`;
  }
}

/** Parse a JavaScript or declaration file (with parent links when `parents`). */
export function parse(text, file, ts = loadTypeScript(), parents = true) {
  const kind = /\.d\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, parents, kind);
}

/** Every comment's [start, end) in an already parsed file. */
export function collectComments(text, source, ts = loadTypeScript()) {
  const ranges = new Map();
  const collect = (position) => {
    for (const range of [...(ts.getLeadingCommentRanges(text, position) ?? []), ...(ts.getTrailingCommentRanges(text, position) ?? [])]) ranges.set(range.pos, range.end);
  };
  const visit = (node) => {
    collect(node.pos);
    collect(node.end);
    ts.forEachChild(node, visit);
  };
  visit(source);
  collect(0);
  return [...ranges].map(([start, end]) => ({ start, end })).sort((a, b) => a.start - b.start);
}

/** Every comment's [start, end) in a JavaScript or declaration file. */
export function commentRanges(text, file, ts = loadTypeScript()) {
  return collectComments(text, parse(text, file, ts, false), ts);
}

/**
 * The ranges a reader sees as prose, from one parse: every comment, and every string literal (or
 * template part) that mentions @omega/ and contains whitespace, so it is a sentence or a code
 * template, not a bare name or label.
 */
export function proseRanges(text, file, ts = loadTypeScript()) {
  const source = parse(text, file, ts, true);
  const strings = [];
  const visit = (node) => {
    const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
    if (literal && node.text.includes("@omega/") && /\s/.test(node.text)) strings.push({ start: node.getStart(source), end: node.getEnd() });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { comments: collectComments(text, source, ts), strings };
}

/** `text` with every shipped package name mapped to its published name (a manifest description, say). */
export function rewriteMentions(dist, text) {
  return text.replace(MENTION, (mention) => publishedMention(dist, mention));
}

/**
 * Rewrite the @omega/* names a reader sees in a published file's documentation and messages: every
 * comment (JSDoc included, so IDE hovers on the .d.ts files), and every string literal that is prose
 * (it contains whitespace: an error message, a tool summary, a code template a function writes out).
 * A shipped package becomes its published name; any other becomes `omega-internal:<name>`, which no
 * package manager can install. A string that is exactly a name or label ("@omega/core" as an
 * OpenTelemetry scope, "@omega/core/subagents" as a provenance id) is data a consumer may key on and is
 * left as it is; it is counted. Run after rewriteText (module specifiers are already mapped).
 */
export function rewriteProse(dist, text, file, ts = loadTypeScript()) {
  if (!text.includes("@omega/")) return { text, comments: 0, strings: 0 };
  const found = proseRanges(text, file, ts);
  const ranges = [
    ...found.comments.map((range) => ({ ...range, kind: "comments" })),
    ...found.strings.map((range) => ({ ...range, kind: "strings" }))
  ].sort((a, b) => a.start - b.start);
  const counts = { comments: 0, strings: 0 };
  let output = "";
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    const segment = text.slice(range.start, range.end).replace(MENTION, (mention) => {
      counts[range.kind] += 1;
      return publishedMention(dist, mention);
    });
    output += text.slice(cursor, range.start) + segment;
    cursor = range.end;
  }
  output += text.slice(cursor);
  return { text: output, ...counts };
}

/**
 * Map install guidance held as data to published names. A string property whose key is a GUIDANCE_KEYS
 * key (`package: "@omega/realtime-room-provider"` in run metadata) and whose whole value is a shipped
 * package name or subpath gets the published name: a reader takes that value as the package to install,
 * so it cannot keep the in-tree name. Any other value is left as it is (a label under another key is data
 * a consumer may key on; an unshipped name stays for held-text-lint to refuse). Run after rewriteProse.
 */
export function rewriteGuidance(dist, text, file, ts = loadTypeScript()) {
  if (!text.includes("@omega/")) return { text, guidance: 0 };
  const source = parse(text, file, ts, true);
  const keyOf = (property) => (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined);
  const edits = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && GUIDANCE_KEYS.has(keyOf(node))) {
      const value = node.initializer;
      const literal = ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value);
      if (literal && /^@omega\/[a-z0-9][a-z0-9-]*(\/[^\s"'`]*)?$/.test(value.text)) {
        const start = value.getStart(source) + 1;
        const end = value.getEnd() - 1;
        let published;
        try {
          published = mapSpecifier(dist, value.text);
        } catch {
          published = undefined;
        }
        if (published !== undefined && text.slice(start, end) === value.text) edits.push({ start, end, published });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  let output = "";
  let cursor = 0;
  for (const edit of edits) {
    output += text.slice(cursor, edit.start) + edit.published;
    cursor = edit.end;
  }
  output += text.slice(cursor);
  return { text: output, guidance: edits.length };
}

/**
 * Rewrite one file's text. Returns the new text, the specifiers it changed, and how many @omega/
 * mentions remain outside module specifiers (comments and string labels, reported but not changed).
 */
export function rewriteText(dist, text, ts = loadTypeScript()) {
  const specifiers = moduleSpecifiers(text, ts).filter((entry) => entry.specifier.startsWith("@omega/"));
  let output = "";
  let cursor = 0;
  const changed = [];
  for (const entry of specifiers) {
    const published = mapSpecifier(dist, entry.specifier);
    output += text.slice(cursor, entry.start) + published;
    cursor = entry.start + entry.specifier.length;
    changed.push({ from: entry.specifier, to: published, kind: entry.kind });
  }
  output += text.slice(cursor);
  const left = moduleSpecifiers(output, ts).filter((entry) => entry.specifier.startsWith("@omega/"));
  if (left.length > 0) {
    throw new Error(`@omega/ specifiers survived the rewrite: ${left.map((entry) => entry.specifier).join(", ")}`);
  }
  const labels = (output.match(/@omega\/[a-z0-9-]+/g) ?? []).length;
  return { text: output, changed, labels };
}
