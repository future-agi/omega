/**
 * Read an API Extractor report (`*.api.md`) into declarations the version gate can compare.
 *
 * A report is one ```ts fence of top-level statements separated by blank lines. Each statement is
 * preceded by `//` comment lines that carry its TSDoc tags (`// @public @deprecated (undocumented)`).
 * With `includeForgottenExports`, types that exported signatures reach but the entry point does not
 * export appear too, without the `export` keyword.
 *
 * What comes out, per report:
 *   declarations  Map name -> { name, kind, exported, tags:Set, code:string, body, statements }.
 *                 Statements of one name (overloads, an interface and a namespace of one name) are
 *                 one declaration: `statements` keeps each one ({ kind, tags, code, body }) so its
 *                 members stay comparable (lib/api-members.mjs); `code` joins them, `tags` is the
 *                 union of their tags, `kind` and `body` are the first statement's, and `body` is
 *                 null when there is more than one.
 *   body          for a statement whose first line opens `{`: its tree (lib/api-member-tree.mjs):
 *                 { header, tail, own, members }, members a Map path -> member at every depth, so a
 *                 member of a union's second arm or of a literal nested in a member has its own key;
 *                 null otherwise.
 *   imports       Map localName -> { name, from } for `import { a as b } from 'x'` lines.
 *   reexports     Map exportedName -> { local, from } for `export { a as b }` lines, and for
 *                 `export default a;` (exported name `default`) and `export = a;` (`export=`).
 *   starExports   module specifiers of `export * from "x"`.
 *
 * A statement the model does not recognise is an error, never skipped: an export the gate cannot see
 * is an export it cannot hold to the policy.
 *
 * Normalization, so the gate reacts to API changes and not to documentation: `(undocumented)` is
 * dropped from comment lines (adding a doc comment is not an API change), `// Warning:` lines are
 * dropped, and trailing whitespace is ignored.
 */

import { codeOfLine, memberKey, normalizeComment, readStatement, tagsOf } from "./api-member-tree.mjs";
import { structuralLines } from "./changelog.mjs";

export { memberKey };

// `const enum` before `const`: `export const enum Color {` is the enum Color, not a const named `enum`.
const DECLARATION = /^(export\s+)?(?:declare\s+)?(?:default\s+)?(abstract\s+class|class|interface|type|function|const\s+enum(?=\s)|const|let|var|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/;
const IMPORT = /^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]([^'"]+)['"];?$/;
const IMPORT_DEFAULT = /^import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"];?$/;
const IMPORT_NAMESPACE = /^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"];?$/;
const REEXPORT = /^export\s+(?:type\s+)?\{([^}]*)\}(?:\s+from\s+['"]([^'"]+)['"])?;?$/;
const STAR = /^export\s+\*\s+from\s+['"]([^'"]+)['"];?$/;
const EXPORT_DEFAULT = /^export\s+(default\s+|=\s*)([A-Za-z_$][\w$]*)\s*;?$/;

/** The ```ts fence of a report, as lines. Throws when the text is not an API Extractor report. */
export function reportBody(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const fences = [];
  structuralLines(lines, undefined, (range) => fences.push(range));
  // Selecting the report's language is format-specific; recognizing its fence is not.
  const fence = fences.find(({ start }) => lines[start].trim() === "```ts");
  if (!fence) throw new Error("not an API Extractor report: no ```ts fence");
  return lines.slice(fence.start + 1, fence.end ?? undefined).map((line) => line.replace(/\s+$/, ""));
}

/** Net count of opening minus closing brackets in a line, ignoring string and template literals. */
export function bracketDelta(line) {
  let depth = 0;
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") depth -= 1;
  }
  return depth;
}

/** Split a statement block into its comment lines and its code lines. */
function splitBlock(block) {
  let index = 0;
  const comments = [];
  while (index < block.length && block[index].trimStart().startsWith("//")) {
    const kept = normalizeComment(block[index]);
    if (kept) comments.push(kept);
    index += 1;
  }
  return { comments, code: block.slice(index) };
}

function parseNames(list) {
  return list
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [local, exported] = part.replace(/^type\s+/, "").split(/\s+as\s+/);
      return { local: local.trim(), exported: (exported ?? local).trim() };
    });
}

/** Parse a report's text. */
export function parseReport(text) {
  const body = reportBody(text);
  // Statements are separated by blank lines, but a blank line inside an open literal (between the
  // statements of a namespace) belongs to the statement around it.
  const blocks = [];
  let block = [];
  let depth = 0;
  let inComment = false;
  for (const line of body) {
    if (line.trim() === "" && depth <= 0 && !inComment) {
      if (block.length) blocks.push(block);
      block = [];
      depth = 0;
    } else if (line.trim() !== "") {
      block.push(line);
      const read = codeOfLine(line, inComment);
      depth += bracketDelta(read.code);
      inComment = read.inComment;
    }
  }
  if (block.length) blocks.push(block);

  const declarations = new Map();
  const imports = new Map();
  const reexports = new Map();
  const starExports = [];
  for (const raw of blocks) {
    const { comments, code } = splitBlock(raw);
    if (code.length === 0) continue;
    const first = code[0];
    let match;
    // Import and forwarding statements are one line each, and API Extractor groups the imports
    // without blank lines between them: read every line of such a block.
    if (code.every((line) => IMPORT.test(line) || IMPORT_DEFAULT.test(line) || IMPORT_NAMESPACE.test(line) || STAR.test(line) || REEXPORT.test(line) || EXPORT_DEFAULT.test(line))) {
      for (const line of code) {
        if ((match = IMPORT.exec(line))) for (const { local, exported } of parseNames(match[1])) imports.set(exported, { name: local, from: match[2] });
        else if ((match = IMPORT_DEFAULT.exec(line))) imports.set(match[1], { name: "default", from: match[2] });
        else if ((match = IMPORT_NAMESPACE.exec(line))) imports.set(match[1], { name: "*", from: match[2] });
        else if ((match = STAR.exec(line))) starExports.push(match[1]);
        else if ((match = REEXPORT.exec(line))) for (const { local, exported } of parseNames(match[1])) reexports.set(exported, { local, from: match[2] ?? null });
        else if ((match = EXPORT_DEFAULT.exec(line))) reexports.set(match[1].startsWith("=") ? "export=" : "default", { local: match[2], from: null });
      }
      continue;
    }
    match = DECLARATION.exec(first);
    // The package-documentation note is a comment-only block (no code); anything else unknown fails.
    if (!match) throw new Error(`unrecognised statement in the API report: ${JSON.stringify(first.slice(0, 120))}; teach scripts/version-policy/lib/api-report-model.mjs to read it`);
    const kind = match[2].replace(/\s+/g, " ");
    const name = match[3];
    const exported = Boolean(match[1]);
    const tags = tagsOf(comments);
    const statement = { kind, tags, code: code.join("\n"), body: readStatement(code) };
    const existing = declarations.get(name);
    if (existing) {
      // Overloads, or a value and a type of one name: one declaration that keeps every statement.
      existing.statements.push(statement);
      existing.code = `${existing.code}\n${statement.code}`;
      for (const tag of tags) existing.tags.add(tag);
      existing.exported = existing.exported || exported;
      existing.body = null;
      continue;
    }
    declarations.set(name, { name, kind, exported, tags: new Set(tags), code: statement.code, body: statement.body, statements: [statement] });
  }
  // A re-export of an imported name is part of the surface: record where it comes from.
  for (const [exported, { local, from }] of reexports) {
    if (from === null && imports.has(local)) reexports.set(exported, { local: imports.get(local).name, from: imports.get(local).from });
  }
  return { declarations, imports, reexports, starExports };
}

/**
 * A declaration as it reads under the exported name `name`: `export` and `declare` dropped from its
 * statement lines and its own name replaced, so `function createThing_2(...)` behind
 * `export { createThing_2 as createThing }` compares with `export function createThing(...)`.
 */
export function restateDeclaration(declaration, name) {
  const own = new RegExp(`(?<![\\w$])${declaration.name.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
  const restate = (code) => code.split("\n").map((line) => {
    const statement = /^\S/.test(line) ? line.replace(/^(?:export\s+)?(?:declare\s+)?/, "") : line;
    return name === declaration.name ? statement : statement.replace(own, name);
  });
  const statements = declaration.statements.map((statement) => {
    const lines = restate(statement.code);
    return { ...statement, code: lines.join("\n"), body: statement.body ? readStatement(lines) : null };
  });
  const body = statements.length === 1 ? statements[0].body : null;
  return { ...declaration, name, exported: true, code: statements.map((statement) => statement.code).join("\n"), body, statements };
}

/** Every exported name of a parsed report: declarations, re-exports and `export *` sources. */
export function exportedNames(report) {
  const names = new Set();
  for (const declaration of report.declarations.values()) if (declaration.exported) names.add(declaration.name);
  for (const name of report.reexports.keys()) names.add(name);
  return names;
}

/** Identifiers in a piece of code that name another declaration of the same report. */
export function referencedDeclarations(code, declarations) {
  const found = new Set();
  for (const token of code.match(/[A-Za-z_$][\w$]*/g) ?? []) if (declarations.has(token)) found.add(token);
  return found;
}
