/**
 * Printed types and signatures with linkable spans (model TypeText). The text is the author's own
 * source text with comments removed and whitespace collapsed; every type-reference identifier becomes
 * a ref span that points at a reference symbol id, or is marked external.
 */
import ts from "typescript";

/** Collapse whitespace and drop comments, returning the text and an original-offset -> output-offset map. */
export function normalize(raw) {
  let out = "";
  const map = new Array(raw.length + 1).fill(-1);
  let quote = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      map[i] = out.length;
      out += ch;
      if (ch === "\\") { i += 1; map[i] = out.length; out += raw[i] ?? ""; } else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") { while (i < raw.length && raw[i] !== "\n") i += 1; i -= 1; continue; }
    if (ch === "/" && raw[i + 1] === "*") { const end = raw.indexOf("*/", i + 2); i = end === -1 ? raw.length : end + 1; continue; }
    if (/\s/.test(ch)) { if (out.length > 0 && !out.endsWith(" ")) { map[i] = out.length; out += " "; } continue; }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    map[i] = out.length;
    out += ch;
  }
  map[raw.length] = out.length;
  const trimmed = out.replace(/\s+$/, "");
  // Remove padding spaces just inside brackets so `{ a: 1 }` stays and `( a )` does not matter to refs.
  return { text: trimmed, map };
}

/**
 * Builds one TypeText from pieces: literal strings and source nodes. `resolveRef(identifier)` returns
 * `{ target }`, `{ external }` or undefined.
 */
export class TypeBuilder {
  constructor(resolveRef, checker) {
    this.resolveRef = resolveRef;
    this.checker = checker;
    this.text = "";
    this.refs = [];
  }

  lit(s) {
    this.text += s;
    return this;
  }

  /** Append the printed source of `node`, collecting refs for the identifiers that name types/values. */
  node(node) {
    const sf = node.getSourceFile();
    const start = node.getStart(sf);
    const raw = sf.text.slice(start, node.end);
    const { text, map } = normalize(raw);
    const base = this.text.length;
    const visit = (n) => {
      if (ts.isIdentifier(n) && this.isRefPosition(n)) {
        const ref = this.resolveRef(n);
        const off = n.getStart(sf) - start;
        const s = map[off];
        const e = map[off + n.text.length - 1];
        if (ref && s >= 0 && e >= 0 && text.slice(s, e + 1) === n.text) this.refs.push({ start: base + s, end: base + e + 1, ...ref });
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    this.text += text;
    return this;
  }

  isRefPosition(id) {
    const p = id.parent;
    if (!p) return false;
    if (ts.isTypeReferenceNode(p) && p.typeName === id) return true;
    if (ts.isQualifiedName(p) && p.right === id && (ts.isTypeReferenceNode(p.parent) || ts.isTypeQueryNode(p.parent) || ts.isQualifiedName(p.parent))) return true;
    if (ts.isQualifiedName(p) && p.left === id) return false;
    if (ts.isExpressionWithTypeArguments(p) && p.expression === id) return true;
    if (ts.isPropertyAccessExpression(p) && p.name === id && ts.isExpressionWithTypeArguments(p.parent)) return true;
    if (ts.isTypeQueryNode(p) && p.exprName === id) return true;
    return false;
  }

  build() {
    const refs = this.refs.sort((a, b) => a.start - b.start);
    return refs.length > 0 ? { text: this.text, refs } : { text: this.text };
  }
}

/** A TypeText for a plain string that has no refs (inferred types). */
export function plainType(text, limit = 1200) {
  const flat = text.replace(/\s+/g, " ").trim();
  return { text: flat.length > limit ? `${flat.slice(0, limit)} …` : flat };
}
