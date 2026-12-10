#!/usr/bin/env node
// Best-effort lint, not a completeness guarantee; the fresh-process load-order regression is the proof.
// Check reads reachable during module evaluation, with their same-file call paths.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Conservative, same-file module-evaluation call graph; imports are not followed.
// Unknown callees may run function arguments synchronously. Known registrars defer them.
export function checkSource(ts, file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  if (source.parseDiagnostics.length) throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(source.parseDiagnostics[0].messageText, '\n')}`);
  if (source.isDeclarationFile) return [];
  const host = {
    getSourceFile: name => name === file ? source : undefined,
    getDefaultLibFileName: () => '', writeFile() {}, getCurrentDirectory: () => '/',
    getDirectories: () => [], fileExists: name => name === file,
    readFile: name => name === file ? text : undefined,
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
  };
  const checker = ts.createProgram([file], { noLib: true, noResolve: true,
    target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve }, host).getTypeChecker();
  const symbol = node => ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
  const late = new Map();
  let seenStatement = false;
  for (const statement of source.statements) {
    const equals = ts.isImportEqualsDeclaration(statement);
    if (!ts.isImportDeclaration(statement) && !equals) { seenStatement = true; continue; }
    const clause = equals ? statement : statement.importClause;
    if (!seenStatement || !clause || clause.isTypeOnly) continue;
    const names = clause.name ? [clause.name] : [];
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) names.push(clause.namedBindings.name);
      else for (const item of clause.namedBindings.elements) if (!item.isTypeOnly) names.push(item.name);
    }
    for (const name of names) if (symbol(name)) late.set(symbol(name), {
      name: name.text, statement, module: equals ? statement.moduleReference.getText(source) : statement.moduleSpecifier.text,
    });
  }
  if (!late.size) return [];
  const findings = new Map(), active = new Set();
  const line = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const unwrap = node => {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
      || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)
      || ts.isSatisfiesExpression(node) || ts.isExpressionWithTypeArguments(node))) node = node.expression;
    return node;
  };
  const isClass = node => ts.isClassDeclaration(node) || ts.isClassExpression(node);
  // Values retain their caller environment when forwarded as parameters.
  function resolve(node, state, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if (ts.isFunctionLike(node) || isClass(node) || ts.isObjectLiteralExpression(node)) return { node, state };
    if (node.kind === ts.SyntaxKind.ThisKeyword) return state.self;
    if (ts.isNewExpression(node)) return resolve(node.expression, state, seen);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : node.argumentExpression?.text;
      const owner = resolve(node.expression, state, seen);
      const members = owner?.node.members ?? owner?.node.properties ?? [];
      const member = members.find(m => m.name?.text === key);
      if (member) return resolve(member.initializer ?? member, { ...owner.state, self: owner }, seen);
    }
    const sym = symbol(node);
    if (state.env.has(sym)) return state.env.get(sym);
    for (const declaration of sym?.declarations ?? []) {
      if (declaration.getSourceFile() !== source) continue;
      if (ts.isFunctionLike(declaration) || isClass(declaration)) return { node: declaration, state };
      if (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration))
        return resolve(declaration.initializer, state, seen);
      if (ts.isShorthandPropertyAssignment(declaration)) return resolve(declaration.name, state, seen);
    }
  }
  function step(state, node, label) { return { ...state, path: [...state.path, `${label}@${line(node)}`] }; }
  function invoke(value, args, state, site, construct = false) {
    if (!value || active.has(value.node)) return;
    const target = value.node;
    let next = { ...value.state, position: state.position, path: state.path, env: new Map(value.state.env) };
    active.add(target);
    try {
      if (isClass(target)) {
        if (!construct) return;
        next = step(next, site, `new ${target.name?.text ?? '<class>'}`);
        next.self = value;
        for (const h of target.heritageClauses ?? []) if (h.token === ts.SyntaxKind.ExtendsKeyword)
          for (const t of h.types) invoke(resolve(t.expression, next), args, next, site, true);
        for (const m of target.members) {
          if (ts.isPropertyDeclaration(m) && !ts.hasSyntacticModifier(m, ts.ModifierFlags.Static))
            visit(m.initializer, step(next, m, `field ${m.name.getText(source)}`));
          if (ts.isConstructorDeclaration(m)) invoke({ node: m, state: next }, args, next, m);
        }
        return;
      }
      // Calling a generator creates an iterator; its body is not run by that call.
      if (!ts.isFunctionLike(target) || target.asteriskToken) return;
      next = step(next, site, target.name?.getText(source) ?? '<callback/IIFE>');
      for (let i = 0; i < target.parameters.length; i++) {
        const p = target.parameters[i];
        const parameter = symbol(p.name);
        if (parameter) next.env.set(parameter, args[i] ?? resolve(p.initializer, next));
        if (!args[i]) visit(p.initializer, next);
        visitBinding(p.name, next);
      }
      visit(target.body, next);
    } finally { active.delete(target); }
  }
  function deferred(callee) {
    // Match actual imported test/timer registrars, not arbitrary local same-named functions.
    let root = unwrap(callee), member;
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root) || ts.isTaggedTemplateExpression(root)) {
      if (ts.isPropertyAccessExpression(root)) member = root.name.text;
      root = unwrap(ts.isTaggedTemplateExpression(root) ? root.tag : root.expression);
    }
    const registrars = /^(setTimeout|setInterval|setImmediate|queueMicrotask|it|test|describe|suite|before|after|beforeAll|afterAll|beforeEach|afterEach)$/;
    const declarations = symbol(root)?.declarations ?? [];
    for (const d of declarations) {
      let imp = d;
      while (imp && !ts.isImportDeclaration(imp)) imp = imp.parent;
      const name = ts.isNamespaceImport(d) ? member : (d.propertyName ?? d.name)?.text;
      if (imp && /^(vitest|@jest\/globals|node:test|node:timers(?:\/promises)?)$/.test(imp.moduleSpecifier.text)
        && registrars.test(name)) return true;
    }
    if (ts.isIdentifier(root) && !declarations.length && registrars.test(root.text)) return true;
    // These APIs store callbacks in collections or register them for a later turn.
    return ts.isPropertyAccessExpression(callee)
      && /^(then|catch|finally|on|once|addListener|addEventListener|nextTick|push|unshift|set|add)$/.test(callee.name.text);
  }
  function visitName(name, state) { if (name && ts.isComputedPropertyName(name)) visit(name.expression, state); }
  function decorators(node, state) { for (const d of ts.getDecorators(node) ?? []) visit(d.expression, state); }
  function visitBinding(name, state) {
    if (ts.isIdentifier(name)) return;
    for (const e of name.elements) {
      if (ts.isOmittedExpression(e)) continue;
      visitName(e.propertyName, state); visit(e.initializer, state); visitBinding(e.name, state);
    }
  }
  function visit(node, state) {
    if (!node) return;
    // TS classifies instantiation expressions as TypeNodes, but their operand is a value.
    if (ts.isExpressionWithTypeArguments(node)) { visit(node.expression, state); return; }
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
      || ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)) return;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      visit(node.expression, state);
      for (const a of node.arguments ?? []) visit(a, state);
      let callee = unwrap(node.expression), args = [...(node.arguments ?? [])];
      if (ts.isPropertyAccessExpression(callee) && /^(call|apply)$/.test(callee.name.text)) {
        args = callee.name.text === 'apply' && args[1] && ts.isArrayLiteralExpression(args[1]) ? [...args[1].elements] : args.slice(1);
        callee = unwrap(callee.expression);
      }
      const values = args.map(a => resolve(a, state) ?? { node: a, state });
      const local = resolve(callee, state);
      if (local) invoke(local, values, state, node, ts.isNewExpression(node));
      else if (!deferred(callee)) for (const value of values)
        invoke(value, [], step(state, node, `callback of ${callee.getText(source)}`), node);
      return;
    }
    if (isClass(node)) {
      state = { ...state, self: { node, state } };
      decorators(node, state);
      for (const h of node.heritageClauses ?? []) if (h.token === ts.SyntaxKind.ExtendsKeyword)
        for (const t of h.types) visit(t.expression, state);
      for (const m of node.members) {
        if (ts.hasSyntacticModifier(m, ts.ModifierFlags.Ambient)) continue;
        decorators(m, state); visitName(m.name, state);
        for (const parameter of m.parameters ?? []) decorators(parameter, state);
        if (ts.isClassStaticBlockDeclaration(m)) visit(m.body, step(state, m, 'static block'));
        else if (ts.isPropertyDeclaration(m) && ts.hasSyntacticModifier(m, ts.ModifierFlags.Static))
          visit(m.initializer, step(state, m, 'static field'));
      }
      return;
    }
    if (ts.isFunctionLike(node)) { visitName(node.name, state); return; }
    if (ts.isVariableDeclaration(node)) { visitBinding(node.name, state); visit(node.initializer, state); return; }
    if (ts.isPropertyAssignment(node)) { visitName(node.name, state); visit(node.initializer, state); return; }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      visit(node.expression, state);
      if (ts.isElementAccessExpression(node)) visit(node.argumentExpression, state);
      const value = resolve(node, state);
      if (value && ts.isGetAccessorDeclaration(value.node)) invoke(value, [], state, node);
      return;
    }
    if (ts.isEnumDeclaration(node)) { for (const m of node.members) visit(m.initializer, state); return; }
    if (ts.isLabeledStatement(node)) { visit(node.statement, state); return; }
    if (ts.isBreakOrContinueStatement(node)) return;
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      if ((ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node))
        || (ts.isCatchClause(parent) && parent.variableDeclaration?.name === node)
        || (ts.isModuleDeclaration(parent) && parent.name === node)
        || (ts.isJsxAttribute(parent) && parent.name === node) || ts.isJsxClosingElement(parent)) return;
      if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return;
      const binding = late.get(symbol(node));
      if (binding && state.position < binding.statement.getStart(source) && !findings.has(node.pos))
        findings.set(node.pos, { file, line: line(node), binding: binding.name, importLine: line(binding.statement),
          module: binding.module, callPath: [...state.path, `read ${binding.name}@${line(node)}`] });
      return;
    }
    ts.forEachChild(node, child => visit(child, state));
  }
  for (const statement of source.statements) visit(statement, {
    position: statement.getStart(source), path: [`module@${line(statement)}`], env: new Map(),
  });
  return [...findings.values()].sort((a, b) => a.line - b.line);
}

export function readSources(root, gitRef, gitDir) {
  if (gitRef) {
    const git = gitDir ? ['--git-dir', gitDir] : ['-C', root];
    const sha = execFileSync('git', [...git, 'rev-parse', '--verify', `${gitRef}^{commit}`], { encoding: 'utf8' }).trim();
    const files = execFileSync('git', [...git, 'ls-tree', '-rz', '--name-only', sha, '--', 'packages'], { encoding: 'utf8' })
      .split('\0').filter(isSource);
    const batch = execFileSync('git', [...git, 'cat-file', '--batch'], {
      input: files.map(file => `${sha}:${file}\n`).join(''), maxBuffer: 256 * 1024 * 1024,
    });
    let offset = 0;
    return files.map(file => {
      const end = batch.indexOf(10, offset);
      const header = batch.subarray(offset, end).toString();
      if (!/^[0-9a-f]+ blob \d+$/.test(header)) throw new Error(`Cannot read ${file}: ${header}`);
      const size = Number(header.split(' ')[2]);
      const text = batch.subarray(end + 1, end + 1 + size).toString();
      offset = end + 2 + size;
      return [file, text];
    });
  }
  const result = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.isSymbolicLink()) continue;
      const name = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else if (isSource(name)) result.push([name, fs.readFileSync(path.join(root, name), 'utf8')]);
    }
  }
  walk('packages');
  return result.sort(([a], [b]) => a.localeCompare(b));
}
function isSource(file) { return /^packages\/.*\/src\/.*\.tsx?$/.test(file); }

export function main(args) {
  let root = process.cwd(), gitRef, gitDir, json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (['--root', '--git-ref', '--git-dir'].includes(args[i]) && args[i + 1]) {
      const key = args[i++], value = args[i];
      if (key === '--root') root = path.resolve(value);
      else if (key === '--git-ref') gitRef = value;
      else gitDir = value;
    } else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
  }
  const ts = createRequire(path.join(root, 'package.json'))('typescript');
  const sources = readSources(root, gitRef, gitDir);
  const findings = sources.flatMap(([file, text]) => checkSource(ts, file, text));
  if (json) console.log(JSON.stringify({ filesChecked: sources.length, findings }, null, 2));
  else {
    for (const f of findings) console.log(`${f.file}:${f.line}: ${f.binding} read before import at ${f.file}:${f.importLine} (${f.module}); ${f.callPath.join(" -> ")}`);
    console.log(`${sources.length} files checked; ${findings.length} late-import reads`);
  }
  return findings.length ? 1 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
