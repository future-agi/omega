/** Members of classes, interfaces, enums and object-literal type aliases (model Member). */
import ts from "typescript";
import { memberAnchor, memberId } from "../model/ids.mjs";
import { makeSignature, overloadSet, typeText, inferredType } from "./signature.mjs";
import { parseDoc } from "./tsdoc.mjs";

const hasMod = (node, kind) => Boolean(node.modifiers?.some((m) => m.kind === kind));
const isPrivateName = (name) => name && ts.isPrivateIdentifier(name);

export function memberName(name) {
  if (!name) return "";
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return name.getText();
}

function visibility(node) {
  if (hasMod(node, ts.SyntaxKind.PrivateKeyword)) return "private";
  if (hasMod(node, ts.SyntaxKind.ProtectedKeyword)) return "protected";
  return "public";
}

class Anchors {
  constructor() {
    this.used = new Set();
  }
  next(name, isStatic) {
    const base = memberAnchor(name, isStatic);
    let anchor = base;
    for (let n = 2; this.used.has(anchor); n += 1) anchor = `${base}-${n}`;
    this.used.add(anchor);
    return anchor;
  }
}

/** Attach doc, deprecation and source to a member and tell whether it is hidden (`@internal`). */
function decorate(ctx, member, decl, parsed) {
  if (parsed.doc) member.doc = parsed.doc;
  if (parsed.tags.deprecated !== undefined) member.deprecated = { message: parsed.tags.deprecated || undefined };
  if (parsed.tags.default !== undefined && member.default === undefined) member.default = parsed.tags.default;
  member.source = ctx.sourceRef(decl);
  return member;
}

function sigsFor(ctx, decls, name, keyword) {
  return overloadSet(decls).map((d) => {
    const parsed = parseDoc(d, ctx);
    const sig = makeSignature(ctx, d, { name, keyword, tags: parsed.tags });
    if (parsed.doc && decls.length > 1) sig.doc = parsed.doc;
    return sig;
  });
}

/** Members written in the declaration of a class (constructor, parameter properties, fields, methods, accessors). */
function classMembers(ctx, decl, anchors) {
  const out = [];
  const methods = new Map();
  const accessors = new Map();
  const ctors = decl.members.filter((m) => ts.isConstructorDeclaration(m));
  if (ctors.length > 0 && !ctors.every((c) => visibility(c) === "private")) {
    const pub = ctors.filter((c) => visibility(c) !== "private");
    const first = parseDoc(pub[0], ctx);
    const member = { name: "constructor", anchor: anchors.next("constructor", false), kind: "constructor", signatures: sigsFor(ctx, pub, undefined, "new") };
    if (visibility(pub[0]) === "protected") member.visibility = "protected";
    out.push(decorate(ctx, member, pub[0], first));
    for (const c of pub) {
      for (const p of c.parameters) {
        if (!p.modifiers?.some((m) => [ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(m.kind))) continue;
        if (visibility(p) === "private" || !ts.isIdentifier(p.name)) continue;
        const member = { name: p.name.text, anchor: anchors.next(p.name.text, false), kind: "property" };
        if (hasMod(p, ts.SyntaxKind.ReadonlyKeyword)) member.readonly = true;
        if (p.questionToken) member.optional = true;
        member.type = p.type ? typeText(ctx, p.type) : inferredType(ctx, p);
        const tag = parseDoc(c, ctx).tags.params.get(p.name.text);
        if (tag) member.doc = { summary: tag.split(/(?<=[.!?])\s/)[0], markdown: tag };
        member.source = ctx.sourceRef(p);
        if (visibility(p) === "protected") member.visibility = "protected";
        out.push(member);
      }
    }
  }
  for (const m of decl.members) {
    if (ts.isConstructorDeclaration(m) || ts.isClassStaticBlockDeclaration?.(m) || ts.isSemicolonClassElement(m)) continue;
    if (isPrivateName(m.name) || visibility(m) === "private") continue;
    const isStatic = hasMod(m, ts.SyntaxKind.StaticKeyword);
    if (ts.isIndexSignatureDeclaration(m)) {
      const parsed = parseDoc(m, ctx);
      const member = { name: m.getText().replace(/\s+/g, " ").replace(/;$/, ""), anchor: anchors.next("index-signature", isStatic), kind: "index-signature" };
      if (m.type) member.type = typeText(ctx, m.type);
      out.push(decorate(ctx, member, m, parsed));
      continue;
    }
    const name = memberName(m.name);
    if (ts.isMethodDeclaration(m)) {
      const key = `${isStatic}:${name}`;
      if (!methods.has(key)) methods.set(key, []);
      methods.get(key).push(m);
    } else if (ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) {
      const key = `${isStatic}:${name}`;
      if (!accessors.has(key)) accessors.set(key, []);
      accessors.get(key).push(m);
    } else if (ts.isPropertyDeclaration(m)) {
      const parsed = parseDoc(m, ctx);
      if (parsed.tags.internal) continue;
      const member = { name, anchor: anchors.next(name, isStatic), kind: "property" };
      if (isStatic) member.static = true;
      if (hasMod(m, ts.SyntaxKind.ReadonlyKeyword)) member.readonly = true;
      if (m.questionToken) member.optional = true;
      if (visibility(m) === "protected") member.visibility = "protected";
      member.type = m.type ? typeText(ctx, m.type) : inferredType(ctx, m);
      if (m.initializer && m.initializer.getText().length <= 120) member.default = m.initializer.getText().replace(/\s+/g, " ");
      out.push(decorate(ctx, member, m, parsed));
    }
  }
  for (const [key, group] of methods) {
    const decls = group;
    const parsed = parseDoc(overloadSet(decls)[0], ctx);
    if (parsed.tags.internal) continue;
    const isStatic = key.startsWith("true:");
    const name = memberName(decls[0].name);
    const member = { name, anchor: anchors.next(name, isStatic), kind: "method", signatures: sigsFor(ctx, decls, name, "") };
    if (isStatic) member.static = true;
    if (visibility(decls[0]) === "protected") member.visibility = "protected";
    if (decls[0].questionToken) member.optional = true;
    out.push(decorate(ctx, member, decls[0], parsed));
  }
  for (const [key, group] of accessors) {
    const getter = group.find((d) => ts.isGetAccessorDeclaration(d));
    const setter = group.find((d) => ts.isSetAccessorDeclaration(d));
    const primary = getter ?? setter;
    const parsed = parseDoc(getter ?? setter, ctx);
    if (parsed.tags.internal) continue;
    const isStatic = key.startsWith("true:");
    const name = memberName(primary.name);
    const member = { name, anchor: anchors.next(name, isStatic), kind: "accessor" };
    if (isStatic) member.static = true;
    if (!setter) member.readonly = true;
    if (visibility(primary) === "protected") member.visibility = "protected";
    const typeNode = getter?.type ?? setter?.parameters[0]?.type;
    member.type = typeNode ? typeText(ctx, typeNode) : inferredType(ctx, primary);
    out.push(decorate(ctx, member, primary, parsed));
  }
  return out;
}

function interfaceMembers(ctx, decls, anchors) {
  const out = [];
  const methods = new Map();
  for (const decl of decls) {
    for (const m of decl.members) {
      if (ts.isMethodSignature(m)) {
        const key = memberName(m.name);
        if (!methods.has(key)) methods.set(key, []);
        methods.get(key).push(m);
        continue;
      }
      const parsed = parseDoc(m, ctx);
      if (parsed.tags.internal) continue;
      if (ts.isPropertySignature(m)) {
        const name = memberName(m.name);
        const member = { name, anchor: anchors.next(name, false), kind: "property" };
        if (hasMod(m, ts.SyntaxKind.ReadonlyKeyword)) member.readonly = true;
        if (m.questionToken) member.optional = true;
        member.type = m.type ? typeText(ctx, m.type) : inferredType(ctx, m);
        out.push(decorate(ctx, member, m, parsed));
      } else if (ts.isCallSignatureDeclaration(m) || ts.isConstructSignatureDeclaration(m)) {
        const isNew = ts.isConstructSignatureDeclaration(m);
        const member = { name: isNew ? "new" : "call", anchor: anchors.next(isNew ? "new" : "call", false), kind: "call-signature", signatures: [makeSignature(ctx, m, { keyword: isNew ? "new" : "", tags: parsed.tags })] };
        out.push(decorate(ctx, member, m, parsed));
      } else if (ts.isIndexSignatureDeclaration(m)) {
        const member = { name: m.getText().replace(/\s+/g, " ").replace(/;$/, ""), anchor: anchors.next("index-signature", false), kind: "index-signature" };
        if (hasMod(m, ts.SyntaxKind.ReadonlyKeyword)) member.readonly = true;
        if (m.type) member.type = typeText(ctx, m.type);
        out.push(decorate(ctx, member, m, parsed));
      }
    }
  }
  for (const [name, group] of methods) {
    const parsed = parseDoc(group[0], ctx);
    if (parsed.tags.internal) continue;
    const member = { name, anchor: anchors.next(name, false), kind: "method", signatures: sigsFor(ctx, group, name, "") };
    if (group[0].questionToken) member.optional = true;
    out.push(decorate(ctx, member, group[0], parsed));
  }
  return out;
}

function typeLiteralMembers(ctx, literal, anchors) {
  return interfaceMembers(ctx, [literal], anchors);
}

function enumMembers(ctx, decls, anchors) {
  const out = [];
  for (const decl of decls) {
    for (const m of decl.members) {
      const name = memberName(m.name);
      const parsed = parseDoc(m, ctx);
      const member = { name, anchor: anchors.next(name, false), kind: "enum-member" };
      const value = ctx.checker.getConstantValue(m);
      if (m.initializer && m.initializer.getText().length <= 80) member.default = m.initializer.getText().replace(/\s+/g, " ");
      else if (value !== undefined) member.default = JSON.stringify(value);
      out.push(decorate(ctx, member, m, parsed));
    }
  }
  return out;
}

/**
 * Members declared on the symbol itself plus lightweight stubs for inherited ones. A stub carries
 * only name, anchor, kind and `inheritedFrom` (the declaring symbol's member id); the renderer takes
 * the signature and doc from that symbol, so nothing is duplicated.
 */
export function describeMembers(ctx, symbol, kind, decls) {
  const anchors = new Anchors();
  let own = [];
  if (kind === "class") own = classMembers(ctx, decls.find((d) => ts.isClassDeclaration(d) || ts.isClassExpression(d)), anchors);
  else if (kind === "interface") own = interfaceMembers(ctx, decls.filter((d) => ts.isInterfaceDeclaration(d)), anchors);
  else if (kind === "enum") own = enumMembers(ctx, decls.filter((d) => ts.isEnumDeclaration(d)), anchors);
  else if (kind === "type") {
    const alias = decls.find((d) => ts.isTypeAliasDeclaration(d));
    if (alias && ts.isTypeLiteralNode(alias.type)) own = typeLiteralMembers(ctx, alias.type, anchors);
  }
  if (kind === "class" || kind === "interface") own.push(...inheritedStubs(ctx, symbol, decls, own, anchors));
  return own;
}

function inheritedStubs(ctx, symbol, decls, own, anchors) {
  const checker = ctx.checker;
  const names = new Set(own.map((m) => m.name));
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  const stubs = [];
  for (const prop of checker.getPropertiesOfType(type)) {
    const pd = prop.declarations?.[0];
    // A computed key (`[KEY]`) has a compiler-internal symbol name (`__@KEY@<id>`) whose id changes
    // between programs; name the stub the way the declaring member is named, so the anchor matches.
    const name = pd?.name ? memberName(pd.name) : prop.name;
    if (names.has(name)) continue;
    if (!pd || decls.includes(pd.parent)) continue;
    if (visibility(pd) === "private" || isPrivateName(pd.name)) continue;
    const owner = pd.parent;
    const ownerSymbol = owner && (ts.isClassLike(owner) || ts.isInterfaceDeclaration(owner)) ? checker.getSymbolAtLocation(owner.name) : undefined;
    const id = ownerSymbol ? ctx.idOfSymbol(ownerSymbol) : undefined;
    if (!id) continue;
    const isStatic = hasMod(pd, ts.SyntaxKind.StaticKeyword);
    const kind = ts.isMethodDeclaration(pd) || ts.isMethodSignature(pd) ? "method" : ts.isGetAccessorDeclaration(pd) || ts.isSetAccessorDeclaration(pd) ? "accessor" : "property";
    const anchor = anchors.next(name, isStatic);
    stubs.push({ name, anchor, kind, inheritedFrom: memberId(id, memberAnchor(name, isStatic)) });
  }
  return stubs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
