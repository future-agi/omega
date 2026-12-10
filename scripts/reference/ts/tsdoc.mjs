/**
 * TSDoc parsing for the reference extractor: summary, description, tags, `{@link}` resolution and
 * `{@includeCode}` expansion. Uses the TypeScript compiler's own JSDoc parse, so it sees exactly what
 * editors see.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Plain text of a doc body: `{@link X | label}` becomes its label, whitespace is collapsed. */
export function plainText(text) {
  return text
    .replace(/\{@link(?:code|plain)?\s+([^}|\s]+)(?:\s*\|?\s*([^}]*))?\}/g, (_, name, label) => (label && label.trim()) || name)
    .replace(/\s+/g, " ")
    .trim();
}

/** First sentence of a Markdown/plain text, for search excerpts and lists. */
export function firstSentence(text) {
  const flat = plainText(text);
  if (!flat) return "";
  const m = /^(.*?[.!?])(?=\s|$)/.exec(flat);
  return (m ? m[1] : flat).slice(0, 300);
}

/** The JSDoc nodes attached to a declaration (a variable's doc sits on its statement). */
export function jsDocNodes(decl) {
  const host = ts.isVariableDeclaration(decl) && decl.parent?.parent && ts.isVariableStatement(decl.parent.parent) ? decl.parent.parent : decl;
  const own = (host.jsDoc ?? []).filter((d) => ts.isJSDoc(d));
  return own;
}

/**
 * An inline `{@link}` that wraps onto the next comment line comes back from the compiler with that
 * line's ` * ` inside it (`{@link  * MemoryReadQuery}`); remove it so the link reads as written.
 */
export function joinWrappedLinks(value) {
  return value.replace(/\{@link(?:code|plain)?\b[^}]*\}/g, (link) => link.replace(/\s+\*\s+/g, " ").replace(/^(\{@link(?:code|plain)?) {2,}/, "$1 "));
}

const text = (c) => (c === undefined ? "" : joinWrappedLinks(ts.getTextOfJSDocComment(c) ?? ""));
const stripDash = (s) => s.replace(/^\s*-\s+/, "").trim();

/** Expand `{@includeCode path}` to a fenced block. Paths resolve against the repo root, then the package. */
function expandIncludes(markdown, ctx) {
  return markdown.replace(/\{@includeCode\s+([^}\s]+)\s*\}/g, (whole, rel) => {
    const found = [ctx.repoRoot, ctx.packageDir].filter(Boolean).map((base) => path.resolve(base, rel)).find((p) => existsSync(p));
    if (!found) {
      ctx.diagnostics?.push({ code: "include-missing", message: `{@includeCode ${rel}} not found.`, symbol: ctx.symbolName });
      return whole;
    }
    const lang = path.extname(found).slice(1) || "ts";
    return `\`\`\`${lang}\n${readFileSync(found, "utf8").replace(/\s+$/, "")}\n\`\`\``;
  });
}

function collectLinks(nodes, ctx, out) {
  const walk = (comment) => {
    if (!Array.isArray(comment)) return;
    for (const part of comment) {
      if (part.kind !== ts.SyntaxKind.JSDocLink && part.kind !== ts.SyntaxKind.JSDocLinkCode && part.kind !== ts.SyntaxKind.JSDocLinkPlain) continue;
      const label = (part.text ?? "").replace(/^\s*\|\s*/, "").trim();
      const nameText = part.name ? part.name.getText() : "";
      const link = { text: label || nameText };
      if (/^https?:\/\//.test(nameText + (part.text ?? "")) ) link.href = nameText;
      else if (part.name) {
        const target = ctx.linkTarget?.(part.name);
        if (target) link.target = target;
      }
      if (link.text) out.push(link);
    }
  };
  for (const n of nodes) {
    walk(n.comment);
    for (const tag of n.tags ?? []) walk(tag.comment);
  }
}

/**
 * Parse the doc of one declaration. Returns `{ doc, tags }` where `doc` is a model Doc (or undefined)
 * and `tags` has the structured tags the caller attaches to parameters, returns, throws, etc.
 */
export function parseDoc(decl, ctx) {
  const nodes = jsDocNodes(decl);
  const tags = { params: new Map(), typeParams: new Map(), throws: [], examples: [], see: [] };
  if (nodes.length === 0) return { doc: undefined, tags, documented: false };
  const node = nodes[nodes.length - 1];
  const description = expandIncludes(text(node.comment), ctx).trim();
  let remarks = "";
  for (const tag of node.tags ?? []) {
    const name = tag.tagName.text;
    const body = expandIncludes(text(tag.comment), ctx).trim();
    if ((name === "typeParam" || name === "template") && !tag.name && !tag.typeParameters) {
      const m = /^(\w+)\s*(?:-\s*)?([\s\S]*)$/.exec(body);
      if (m) tags.typeParams.set(m[1], m[2].trim());
    } else if (name === "template" && tag.typeParameters) {
      for (const tp of tag.typeParameters) tags.typeParams.set(tp.name.text, stripDash(body));
    } else if (name === "param") tags.params.set(tag.name?.getText() ?? "", stripDash(body));
    else if (name === "returns" || name === "return") tags.returns = body;
    else if (name === "throws" || name === "exception") tags.throws.push({ type: tag.typeExpression?.type?.getText(), doc: body });
    else if (name === "example") tags.examples.push(body);
    else if (name === "remarks") remarks = body;
    else if (name === "see") tags.see.push(body);
    else if (name === "deprecated") tags.deprecated = body;
    else if (name === "since") tags.since = body;
    else if (name === "default" || name === "defaultValue") tags.default = body.replace(/^`+|`+$/g, "");
    else if (name === "category" || name === "group") tags.category = body;
    else if (name === "internal") tags.internal = true;
    else if (name === "experimental" || name === "alpha" || name === "beta") tags.experimental = true;
    else if (name === "packageDocumentation" || name === "module") tags.packageDoc = true;
  }
  const sections = [description];
  if (remarks) sections.push(`#### Remarks\n\n${remarks}`);
  if (tags.examples.length > 0) {
    const ex = tags.examples.map((e) => (/```/.test(e) || /^\{@/.test(e) ? e : `\`\`\`ts\n${e}\n\`\`\``));
    sections.push(`#### ${ex.length > 1 ? "Examples" : "Example"}\n\n${ex.join("\n\n")}`);
  }
  if (tags.see.length > 0) sections.push(`#### See also\n\n${tags.see.map((s) => `- ${s}`).join("\n")}`);
  const markdown = sections.filter(Boolean).join("\n\n").trim();
  const links = [];
  collectLinks([node], ctx, links);
  const doc = markdown || tags.deprecated !== undefined || tags.returns || tags.params.size > 0
    ? { summary: firstSentence(description), markdown, ...(links.length > 0 ? { links } : {}) }
    : undefined;
  return { doc: doc && (doc.markdown || doc.summary) ? doc : undefined, tags, documented: true };
}

/** A Doc built from a plain string (parameter, returns and throws text). */
export const plainDoc = (body) => (body ? { summary: firstSentence(body), markdown: body } : undefined);
