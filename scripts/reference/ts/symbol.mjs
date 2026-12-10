/** One exported declaration -> one model Symbol (without id/module/slug, which collect.mjs assigns). */
import ts from "typescript";
import { describeMembers } from "./members.mjs";
import { inferredType, makeSignature, overloadSet, typeParameters, typeText } from "./signature.mjs";
import { parseDoc } from "./tsdoc.mjs";
import { TypeBuilder } from "./typetext.mjs";

/** Primary kind precedence when one name carries several declaration kinds. */
const PRIMARY = ["class", "enum", "function", "variable", "interface", "type", "namespace"];

export function kindOfDecl(decl) {
  if (ts.isClassDeclaration(decl) || ts.isClassExpression(decl)) return "class";
  if (ts.isInterfaceDeclaration(decl)) return "interface";
  if (ts.isEnumDeclaration(decl)) return "enum";
  if (ts.isFunctionDeclaration(decl)) return "function";
  if (ts.isTypeAliasDeclaration(decl)) return "type";
  if (ts.isModuleDeclaration(decl) || ts.isSourceFile(decl)) return "namespace";
  if (ts.isVariableDeclaration(decl)) {
    const init = decl.initializer;
    return init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? "function" : "variable";
  }
  return "variable";
}

/** `[primaryKind, mergedKinds]` for the declarations of one symbol. */
export function kindsOf(decls) {
  const kinds = [...new Set(decls.map(kindOfDecl))];
  kinds.sort((a, b) => PRIMARY.indexOf(a) - PRIMARY.indexOf(b));
  return [kinds[0] ?? "variable", kinds.slice(1)];
}

const flat = (s) => s.replace(/\s+/g, " ").trim();

function extendsOf(ctx, decls) {
  const ext = [];
  const impl = [];
  for (const d of decls) {
    for (const h of d.heritageClauses ?? []) {
      const target = h.token === ts.SyntaxKind.ImplementsKeyword ? impl : ext;
      for (const t of h.types) target.push(new TypeBuilder(ctx.resolveRef, ctx.checker).node(t).build());
    }
  }
  return [ext, impl];
}

/** Describe one exported symbol. `entry.decls` are the in-repo declarations; `entry.kind` its primary kind. */
export function describeSymbol(ctx, entry) {
  const { decls, kind, mergedKinds } = entry;
  ctx.symbolName = entry.name;
  const out = { name: entry.name, kind };
  if (mergedKinds.length > 0) out.mergedKinds = mergedKinds;
  // Doc: the first declaration (in precedence order) that has one.
  const order = [...decls].sort((a, b) => PRIMARY.indexOf(kindOfDecl(a)) - PRIMARY.indexOf(kindOfDecl(b)));
  let parsed;
  for (const d of order) {
    const p = parseDoc(d, ctx);
    if (p.doc || p.tags.deprecated !== undefined) {
      parsed = p;
      break;
    }
  }
  parsed ??= parseDoc(order[0], ctx);
  if (parsed.doc) out.doc = parsed.doc;
  if (parsed.tags.deprecated !== undefined) out.deprecated = { message: parsed.tags.deprecated || undefined };
  if (parsed.tags.since) out.since = parsed.tags.since;
  if (parsed.tags.experimental) out.experimental = true;
  if (parsed.tags.category) out.category = parsed.tags.category;

  const fnDecls = decls.filter((d) => ts.isFunctionDeclaration(d));
  const fnVar = decls.find((d) => ts.isVariableDeclaration(d) && kindOfDecl(d) === "function");
  const classDecl = decls.find((d) => ts.isClassDeclaration(d) || ts.isClassExpression(d));
  const aliasDecl = decls.find((d) => ts.isTypeAliasDeclaration(d));
  const varDecl = decls.find((d) => ts.isVariableDeclaration(d));
  const tags = parsed.tags;

  if (fnDecls.length > 0) {
    out.signatures = overloadSet(fnDecls).map((d) => {
      const p = parseDoc(d, ctx);
      const sig = makeSignature(ctx, d, { keyword: "function", name: entry.name, tags: p.tags.params.size || p.tags.returns ? p.tags : tags });
      if (p.doc && fnDecls.length > 1) sig.doc = p.doc;
      return sig;
    });
  } else if (fnVar) {
    const fn = fnVar.initializer;
    out.signatures = [makeSignature(ctx, fn, { keyword: "const", name: entry.name, tags })];
    // `const f = (a) => b` prints as `const f(a): b`; make it read like a function.
    out.signatures[0].text = rewriteConst(out.signatures[0].text, entry.name);
  }
  if (classDecl) {
    out.typeParameters = typeParameters(ctx, classDecl.typeParameters, tags.typeParams);
    const [ext, impl] = extendsOf(ctx, decls.filter((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d)));
    if (ext.length) out.extends = ext;
    if (impl.length) out.implements = impl;
  }
  const ifaceDecls = decls.filter((d) => ts.isInterfaceDeclaration(d));
  if (!classDecl && ifaceDecls.length > 0) {
    out.typeParameters = typeParameters(ctx, ifaceDecls[0].typeParameters, tags.typeParams);
    const [ext] = extendsOf(ctx, ifaceDecls);
    if (ext.length) out.extends = ext;
  }
  if (aliasDecl) {
    if (!out.typeParameters) out.typeParameters = typeParameters(ctx, aliasDecl.typeParameters, tags.typeParams);
    if (kind === "type") out.type = typeText(ctx, aliasDecl.type);
  }
  if (kind === "variable" && varDecl) {
    out.type = varDecl.type ? typeText(ctx, varDecl.type) : inferredType(ctx, varDecl);
  }
  if (kind === "namespace" && ts.isSourceFile(decls[0])) out.type = { text: "namespace" };
  if (!out.typeParameters) delete out.typeParameters;
  if (!out.type) delete out.type;

  if (decls.some((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d) || ts.isEnumDeclaration(d) || (ts.isTypeAliasDeclaration(d) && ts.isTypeLiteralNode(d.type)))) {
    const members = describeMembers(ctx, entry.symbol, ts.isEnumDeclaration(decls.find((d) => ts.isEnumDeclaration(d)) ?? {}) ? "enum" : classDecl ? "class" : ifaceDecls.length > 0 ? "interface" : "type", decls);
    if (members.length > 0) out.members = members;
  }
  out.source = ctx.sourceRef(order[0]);
  return out;
}

function rewriteConst(sig, name) {
  const text = sig.text.replace(/^(async )?const /, "$1function ");
  const shift = sig.text.length - text.length;
  const out = { ...sig, text };
  if (sig.refs) out.refs = sig.refs.map((r) => ({ ...r, start: r.start - shift, end: r.end - shift }));
  return out;
}
