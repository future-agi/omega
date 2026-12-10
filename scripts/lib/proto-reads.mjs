// Finds tenancy and option reads that a polluted Object.prototype can answer, and keying code that a polluted
// Object.prototype can bend.
//
// A read `options.orgId` asks Object.prototype whenever `options` has no own `orgId`. A prototype-pollution bug
// anywhere in the process (a JSON merge that writes `__proto__.orgId`, or code that defines an accessor there) then
// supplies the value: a scope gains a tenant, a filter matches another tenant's rows, a policy gains a limit. The
// safe forms read own properties only: `Object.hasOwn(options, "orgId") ? options.orgId : undefined`, or a copy
// made with `Object.assign(Object.create(null), options)` (or a frozen null-prototype constant such as NO_TENANT).
//
// Each file is checked with the TypeScript type checker, so a read is reported only when the declared type lets the
// property be absent: an optional property, a string index signature, a member of a union that lacks it, or an
// untyped (any / unknown) receiver. A required property is also reported when the config's `untrustedRequiredFields`
// names it and its receiver is (or hangs off) a parameter, because a JavaScript or JSON caller can leave it out.
// A gateFileFields entry's `requiredFields` applies only to that entry's file, field and receiver types, including
// local callback results (ruling 367: a pre-action decision's allowed and the chat options' approveTool).
// Both cases have ownership "required-input"; unrelated required properties keep their existing treatment.
// Categories:
//
//   proto-read          `x.orgId`, `x?.orgId`, `x["orgId"]` (not guarded by Object.hasOwn, not on a null-prototype copy)
//   proto-destructure   `const { orgId } = x`, `({ scope = "agent" }) => ...` (a default does not stop an inherited value)
//   proto-in            `"orgId" in x` (the `in` operator walks the prototype chain)
//   proto-index         `rules[kind]` on a string-index map named like a sensitive field (`rules`, `tenantTokens`, ...)
//                       or keyed by a sensitive read: an inherited key (`Object.prototype.workspace = {...}`) answers
//   proto-write         `x.orgId = v` on a plain object: an inherited setter swallows it, an inherited getter makes it throw
//   proto-canonicalize  `out[key] = v` into a plain `{}` inside hashing / keying code: the same [[Set]] problem, so a key or
//                       hash loses a field (setter) or throws (getter)
//   json-key            `JSON.stringify(object)` inside hashing / keying code: a callable Object.prototype.toJSON rewrites it
//   regexp-decision     a regular-expression method resolved at call time (`re.test(x)`, `re.exec(x)`, `s.replace(re, ...)`,
//                       `s.split(re)`, `s.match(re)`, `s.matchAll(re)`, `s.search(re)`) whose result decides a tenancy field,
//                       an identifier or path, a redaction, or an option: `RegExp.prototype` stays unfrozen (lead ruling
//                       57 (1)), so code in the process can replace `exec`, `test` or a `Symbol.replace` method and choose
//                       the answer (P-POLL B2.5, R57-1). The safe form calls a method captured when the module loaded
//                       (the config's `regExpHelpers`: `regExpTest(SAFE_ID, value)`), or a frozen String.prototype method
//
// The scanner is pure (no file system): scanProgram takes a ts.Program. createInMemoryProgram builds one from
// source text, for tests.

import ts from "typescript";

export const CATEGORIES = Object.freeze([
  "proto-read", "proto-destructure", "proto-in", "proto-index", "proto-write", "proto-canonicalize", "json-key", "regexp-decision"
]);

const REGEXP_SUBJECT_METHODS = new Set(["test", "exec"]);
const STRING_REGEXP_METHODS = new Set(["replace", "replaceAll", "split", "match", "matchAll", "search"]);
const DEFAULT_REGEXP_IDENTIFIER = "(?:SAFE|_ID|ID_|^ID$|Id$|PATH|Path|SLUG|Slug|SEGMENT|Segment|NAME_|_NAME|SCOPE|Scope|TENANT|Tenant|KEY_|_KEY)";
const DEFAULT_REGEXP_REDACTION = "(?:[Rr]edact|[Ss]crub|[Mm]ask|[Ss]anitiz|[Ss]ecret|SECRET|TOKEN|[Cc]redential|PASSWORD|API_KEY)";

const DEFAULT_KEYING_FUNCTION = "(?:canonical|Canonical|hash|Hash|digest|Digest|fingerprint|Fingerprint|stable|Stable|[kK]ey$|[kK]eyFor|[kK]eyOf|^key)";
const HAS_OWN_CALLEES = new Set(["Object.hasOwn", "Object.prototype.hasOwnProperty.call", "hasOwnProperty.call"]);

/** Normalise the scanner's options (from scripts/no-proto-reads.config.json). */
export function scannerOptions(config) {
  return {
    fields: new Set(config.fields ?? []),
    indexMaps: new Set(config.indexMaps ?? []),
    hasOwnHelpers: new Set(config.hasOwnHelpers ?? []),
    ownCopyHelpers: new Set(config.ownCopyHelpers ?? []),
    nullPrototypeConstants: new Set(config.nullPrototypeConstants ?? []),
    untrustedRequired: new Set(config.untrustedRequiredFields ?? []),
    keyingFunction: new RegExp(config.keyingFunctionPattern ?? DEFAULT_KEYING_FUNCTION, "u"),
    regExpHelpers: new Set(config.regExpHelpers ?? []),
    regExpIdentifier: new RegExp(config.regExpIdentifierPattern ?? DEFAULT_REGEXP_IDENTIFIER, "u"),
    regExpRedaction: new RegExp(config.regExpRedactionPattern ?? DEFAULT_REGEXP_REDACTION, "u")
  };
}

/** A program over in-memory sources (file name -> text), with the repository's compiler options. For tests. */
export function createInMemoryProgram(sources, compilerOptions = {}) {
  const options = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, noLib: false, skipLibCheck: true,
    types: [], ...compilerOptions
  };
  const host = ts.createCompilerHost(options, true);
  const files = new Map(Object.entries(sources));
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (name) => files.get(name) ?? readFile(name);
  host.fileExists = (name) => files.has(name) || fileExists(name);
  host.getSourceFile = (name, language, onError, shouldCreate) => files.has(name)
    ? ts.createSourceFile(name, files.get(name), language, true, ts.ScriptKind.TS)
    : getSourceFile(name, language, onError, shouldCreate);
  return ts.createProgram([...files.keys()], options, host);
}

/** The root files one package's tsconfig names (its include / exclude), without building a program. */
export function projectFileNames(tsconfigPath) {
  const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  const dir = tsconfigPath.replace(/\/[^/]+$/u, "");
  return ts.parseJsonConfigFileContent(read.config, ts.sys, dir);
}

/**
 * A program for one package's tsconfig (its include/exclude), or for the given root files with its options. `paths`
 * (module specifier -> [file]) maps the workspace's own packages to their sources, so a scan types a cross-package value
 * the same way whether or not the packages were built (P-POLL B2.5: without it, an unbuilt dependency typed every value
 * from it as `any`). `oldProgram` lets the next package's program reuse the source files they share.
 */
export function createProjectProgram(tsconfigPath, rootFiles, { paths, baseUrl, oldProgram } = {}) {
  const parsed = projectFileNames(tsconfigPath);
  const options = { ...parsed.options, noEmit: true, declaration: false, declarationMap: false, sourceMap: false,
    ...(paths === undefined ? {} : { paths, baseUrl }) };
  return ts.createProgram({ rootNames: rootFiles ?? parsed.fileNames, options, oldProgram });
}

function calleeText(node) {
  return ts.isCallExpression(node) ? node.expression.getText().replace(/\s+/gu, "").replace(/\?\./gu, ".") : undefined;
}

function stringKey(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function strip(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression?.(current) || ts.isTypeAssertionExpression(current)) current = current.expression;
  return current;
}

function sameReceiver(a, b) {
  return strip(a).getText().replace(/\s+/gu, "").replace(/\?\./gu, ".") === strip(b).getText().replace(/\s+/gu, "").replace(/\?\./gu, ".");
}

/** True when `expression` is `Object.create(null)`, `{ __proto__: null, ... }`, or wraps one (assign / freeze). */
function isNullPrototypeCreation(expression, options) {
  const node = strip(expression);
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.some((property) => ts.isPropertyAssignment(property) && property.name.getText() === "__proto__"
      && strip(property.initializer).kind === ts.SyntaxKind.NullKeyword);
  }
  if (!ts.isCallExpression(node)) return false;
  const callee = calleeText(node);
  if (callee === "Object.create") return node.arguments.length >= 1 && strip(node.arguments[0]).kind === ts.SyntaxKind.NullKeyword;
  if (callee === "Object.assign" || callee === "Object.freeze") {
    return node.arguments.length >= 1 && isNullPrototypeCreation(node.arguments[0], options);
  }
  const name = ts.isIdentifier(node.expression) ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
  return name !== undefined && options.ownCopyHelpers.has(name);
}

function isPlainObjectCreation(expression) {
  const node = strip(expression);
  if (ts.isObjectLiteralExpression(node)) {
    return !node.properties.some((property) => ts.isPropertyAssignment(property) && property.name.getText() === "__proto__");
  }
  if (ts.isCallExpression(node) && calleeText(node) === "Object.assign" && node.arguments.length >= 1) {
    return isPlainObjectCreation(node.arguments[0]);
  }
  return false;
}

function declarationOf(checker, expression) {
  const node = strip(expression);
  if (!ts.isIdentifier(node)) return undefined;
  const symbol = checker.getSymbolAtLocation(node);
  const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  return declaration;
}

/** True when the receiver is a local bound to a null-prototype object, or a configured null-prototype constant. */
function isNullPrototypeReceiver(checker, receiver, options) {
  const node = strip(receiver);
  if (isNullPrototypeCreation(node, options)) return true;
  if (ts.isIdentifier(node) && options.nullPrototypeConstants.has(node.text)) return true;
  const declaration = declarationOf(checker, node);
  if (declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
    if (isNullPrototypeCreation(declaration.initializer, options)) return true;
    const init = strip(declaration.initializer);
    if (ts.isIdentifier(init) && options.nullPrototypeConstants.has(init.text)) return true;
  }
  if (declaration !== undefined && ts.isParameter(declaration) && reassignedToNullPrototype(declaration, node, options)) return true;
  return false;
}

/**
 * True when a parameter is read after its function reassigned it to a null-prototype value (`input = ownExecInput(input)`,
 * PPOLL-SANDBOX's pattern, which keeps the public parameter name): a statement of the function's own body, before the
 * read, makes that assignment, and every assignment to the parameter anywhere in the function (a nested block or
 * closure included) is such a value, so no path gives the name an object with a prototype again (PPOLL-SANDBOX-b).
 */
function reassignedToNullPrototype(parameter, use, options) {
  const fn = parameter.parent;
  if (!ts.isIdentifier(parameter.name) || fn.body === undefined || !ts.isBlock(fn.body)) return false;
  const name = parameter.name.text;
  const assigned = (node) => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isIdentifier(strip(node.left)) && strip(node.left).text === name;
  let everyAssignmentIsNullPrototype = true;
  const visit = (node) => {
    if (!everyAssignmentIsNullPrototype) return;
    if (assigned(node) && !isNullPrototypeCreation(node.right, options)) everyAssignmentIsNullPrototype = false;
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  if (!everyAssignmentIsNullPrototype) return false;
  return fn.body.statements.some((statement) => statement.end <= use.getStart()
    && ts.isExpressionStatement(statement) && assigned(statement.expression));
}

/** True when the receiver is a local bound to a plain object literal (or `Object.assign({}, ...)`), or a reduce accumulator seeded with `{}`. */
function isPlainObjectReceiver(checker, receiver) {
  const declaration = declarationOf(checker, receiver);
  if (declaration === undefined) return false;
  if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) return isPlainObjectCreation(declaration.initializer);
  if (ts.isParameter(declaration)) {
    const fn = declaration.parent;
    if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.parameters[0] === declaration && ts.isCallExpression(fn.parent)) {
      const call = fn.parent;
      const method = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : undefined;
      return method === "reduce" && call.arguments[0] === fn && call.arguments[1] !== undefined && isPlainObjectCreation(call.arguments[1]);
    }
  }
  return false;
}

function isHasOwnCall(node, receiver, field, options) {
  if (!ts.isCallExpression(node)) return false;
  const callee = calleeText(node);
  const helper = ts.isIdentifier(node.expression) && options.hasOwnHelpers.has(node.expression.text);
  if (callee !== undefined && (HAS_OWN_CALLEES.has(callee) || helper) && node.arguments.length >= 2) {
    return sameReceiver(node.arguments[0], receiver) && (field === undefined || stringKey(node.arguments[1]) === field
      || (!stringKey(node.arguments[1]) && field === null));
  }
  if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "hasOwnProperty" && node.arguments.length >= 1) {
    return sameReceiver(node.expression.expression, receiver) && stringKey(node.arguments[0]) === field;
  }
  return false;
}

function containsHasOwn(node, receiver, field, options) {
  let found = false;
  const visit = (child) => {
    if (found) return;
    if (isHasOwnCall(child, receiver, field, options)) { found = true; return; }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** True when an enclosing `Object.hasOwn(receiver, "field") ? <here> : ...`, `&& <here>` or `if (...) { <here> }` guards the read. */
function isGuarded(node, receiver, field, options) {
  let child = node;
  for (let parent = node.parent; parent !== undefined; child = parent, parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return false;
    if (ts.isConditionalExpression(parent) && parent.whenTrue === child && containsHasOwn(parent.condition, receiver, field, options)) return true;
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.right === child
      && containsHasOwn(parent.left, receiver, field, options)) return true;
    if (ts.isIfStatement(parent) && parent.thenStatement === child && containsHasOwn(parent.expression, receiver, field, options)) return true;
  }
  return false;
}

/**
 * How the declared type holds `name`: "required" (an own property every value has), or why it may be absent:
 * "optional", "index" (a string index signature), "absent" (a union member without it), "untyped" (any / unknown).
 */
export function ownership(checker, type, name) {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return "untyped";
  const parts = type.isUnion() ? type.types : [type];
  const rank = { required: 0, optional: 1, index: 2, absent: 3, untyped: 4 };
  let result = "required";
  const worse = (value) => { if (rank[value] > rank[result]) result = value; };
  for (const part of parts) {
    if (part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Never)) continue;
    if (part.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return "untyped";
    const apparent = checker.getApparentType(part);
    const property = checker.getPropertyOfType(apparent, name);
    if (property === undefined) {
      worse(checker.getIndexInfosOfType(apparent).length > 0 ? "index" : "absent");
      continue;
    }
    if (property.flags & ts.SymbolFlags.Optional) worse("optional");
  }
  return result;
}

function enclosingFunctionNames(node) {
  const names = [];
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (!ts.isFunctionLike(current) && !ts.isClassLike(current)) continue;
    let name;
    if (current.name !== undefined && (ts.isIdentifier(current.name) || ts.isStringLiteral(current.name) || ts.isPrivateIdentifier(current.name))) {
      name = current.name.text;
    } else if (ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
      name = current.parent.name.text;
    } else if (ts.isPropertyAssignment(current.parent)) {
      name = current.parent.name.getText();
    } else if (ts.isConstructorDeclaration(current)) {
      name = "constructor";
    }
    names.unshift(name ?? "<anonymous>");
  }
  return names;
}

/** True when `expression` is a parameter of a function, or a property chain (`input.verifier`) rooted at one. */
function rootedAtParameter(checker, expression) {
  let node = strip(expression);
  while (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) node = strip(node.expression);
  if (!ts.isIdentifier(node)) return false;
  let declaration = declarationOf(checker, node);
  while (declaration !== undefined && ts.isBindingElement(declaration)) declaration = declaration.parent?.parent;
  return declaration !== undefined && ts.isParameter(declaration);
}

function isWriteTarget(node) {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return "assign";
  if (ts.isDeleteExpression(parent)) return "delete";
  return undefined;
}

function siteText(node) {
  const text = node.getText().replace(/\s+/gu, " ");
  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

function lastName(expression) {
  const node = strip(expression);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return stringKey(node.argumentExpression);
  return undefined;
}

function isSensitiveRead(node, options) {
  const inner = strip(node);
  if (ts.isPropertyAccessExpression(inner)) return options.fields.has(inner.name.text);
  if (ts.isElementAccessExpression(inner)) return options.fields.has(stringKey(inner.argumentExpression) ?? "");
  return false;
}

function bindingSourceType(checker, pattern) {
  const parent = pattern.parent;
  if (ts.isVariableDeclaration(parent)) {
    if (parent.initializer !== undefined) return checker.getTypeAtLocation(parent.initializer);
    return checker.getTypeAtLocation(pattern);
  }
  if (ts.isParameter(parent)) return checker.getTypeAtLocation(parent);
  if (ts.isBindingElement(parent)) {
    const outer = bindingSourceType(checker, parent.parent);
    if (outer === undefined) return undefined;
    const key = (parent.propertyName ?? parent.name).getText();
    const property = checker.getPropertyOfType(checker.getApparentType(outer), key);
    return property === undefined ? undefined : checker.getTypeOfSymbolAtLocation(property, parent);
  }
  return checker.getTypeAtLocation(pattern);
}

function isPrimitiveType(type) {
  const primitive = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null
    | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike;
  const parts = type.isUnion() ? type.types : [type];
  return parts.every((part) => (part.flags & primitive) !== 0);
}

const ERROR_CALLEE = /^(?:fail\w*|\w*Fail|\w*Error|assert\w*)$/u;

/** True inside a `throw`, or an argument of `fail(...)` / `new XError(...)`: a message, not a key. */
function inErrorMessage(node) {
  for (let current = node.parent; current !== undefined && !ts.isFunctionLike(current); current = current.parent) {
    if (ts.isThrowStatement(current)) return true;
    if ((ts.isCallExpression(current) || ts.isNewExpression(current)) && (current.arguments ?? []).some((argument) => argument.pos <= node.pos && node.end <= argument.end)) {
      const callee = current.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      if (ERROR_CALLEE.test(name)) return true;
    }
  }
  return false;
}

function endsWithReturn(statement) {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
  if (ts.isBlock(statement)) {
    const last = statement.statements[statement.statements.length - 1];
    return last !== undefined && endsWithReturn(last);
  }
  return false;
}

/** True when an earlier `if (... typeof <argument> === "object" ...) { ...; return }` in an enclosing block already handled objects. */
function narrowedToNonObject(node, argument) {
  const text = strip(argument).getText().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`typeof\\s+${text}\\s*===?\\s*["']object["']`, "u");
  let child = node;
  for (let current = node.parent; current !== undefined; child = current, current = current.parent) {
    if (ts.isBlock(current) || ts.isSourceFile(current)) {
      for (const statement of current.statements) {
        if (statement === child) break;
        if (ts.isIfStatement(statement) && statement.elseStatement === undefined && endsWithReturn(statement.thenStatement)
          && pattern.test(statement.expression.getText())) return true;
      }
    }
    if (ts.isFunctionLike(current)) break;
  }
  return false;
}

function isRegExpType(checker, node) {
  const type = checker.getApparentType(checker.getTypeAtLocation(node));
  const symbol = type.getSymbol?.() ?? type.symbol;
  return symbol?.getName?.() === "RegExp" || (type.isUnion() && type.types.every((part) => part.getSymbol?.()?.getName?.() === "RegExp"));
}

/** Why a call that runs a regular-expression method decides something (R57-1), or undefined when it does not. */
function regExpDecision(checker, node, options) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  const method = node.expression.name.text;
  let pattern;
  let subject;
  if (REGEXP_SUBJECT_METHODS.has(method)) {
    pattern = node.expression.expression;
    subject = node.arguments[0];
  } else if (STRING_REGEXP_METHODS.has(method) && node.arguments.length >= 1) {
    pattern = node.arguments[0];
    subject = node.expression.expression;
  } else return undefined;
  if (pattern === undefined || subject === undefined || !isRegExpType(checker, pattern) || inErrorMessage(node)) return undefined;
  const inner = strip(pattern);
  // An option, rule or policy object's pattern, read and then called: `options.allow.test(id)`, `rule.match.exec(x)`.
  if ((ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) && inner.expression.kind !== ts.SyntaxKind.ThisKeyword) {
    const root = strip(inner.expression);
    if (!(ts.isIdentifier(root) && /^[A-Z][A-Z0-9_]*$/u.test(root.text))) return { kind: "option", pattern: siteText(inner) };
  }
  if (isSensitiveRead(subject, options)) return { kind: "field", pattern: siteText(inner) };
  const name = lastName(inner) ?? siteText(inner);
  if ((method === "replace" || method === "replaceAll") && (options.regExpRedaction.test(name)
    || enclosingFunctionNames(node).some((fn) => options.regExpRedaction.test(fn)))) return { kind: "redaction", pattern: name };
  if (REGEXP_SUBJECT_METHODS.has(method) && options.regExpIdentifier.test(name)) return { kind: "identifier", pattern: name };
  return undefined;
}

/** Scan one source file of a program. Returns findings with file (as given), line, column, category, field and site. */
export function scanSourceFile(program, sourceFile, options, fileLabel = sourceFile.fileName, filter = undefined) {
  const checker = program.getTypeChecker();
  const findings = [];
  const add = (node, category, field, extra = {}) => {
    const functions = enclosingFunctionNames(node);
    if (filter !== undefined && !filter(functions)) return;
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    findings.push({ file: fileLabel, line: line + 1, column: character + 1, category, field, fn: functions.join(".") || "<module>",
      site: siteText(node), ...extra });
  };
  const keying = (node) => enclosingFunctionNames(node).some((name) => options.keyingFunction.test(name));

  // A field a gate file adds (gateFileFields, PPOLL-SANDBOX-b) counts off a receiver of one of its request types only.
  const typedField = (name, type) => {
    const types = options.typedFields?.get(name);
    return types !== undefined && type !== undefined && hasNamedType(checker, type, types);
  };
  const typedRequiredField = (name, type) => {
    const types = options.typedRequiredFields?.get(name);
    return types !== undefined && type !== undefined && hasNamedType(checker, type, types);
  };
  const counts = (name, receiver) => name !== undefined && (options.fields.has(name) || typedField(name, checker.getTypeAtLocation(receiver)));
  const visit = (node) => {
    // x.field / x?.field / x["field"]
    if ((ts.isPropertyAccessExpression(node) && counts(node.name.text, node.expression))
      || (ts.isElementAccessExpression(node) && counts(stringKey(node.argumentExpression) ?? "", node.expression))) {
      const field = ts.isPropertyAccessExpression(node) ? node.name.text : stringKey(node.argumentExpression);
      const receiver = node.expression;
      const write = isWriteTarget(node);
      const nullProto = isNullPrototypeReceiver(checker, receiver, options);
      if (write === "assign") {
        const kind = ownership(checker, checker.getTypeAtLocation(receiver), field);
        if (!nullProto && (kind !== "required" || isPlainObjectReceiver(checker, receiver))) {
          add(node, "proto-write", field, { ownership: kind, receiver: siteText(receiver) });
        }
      } else if (write === undefined && !nullProto && receiver.kind !== ts.SyntaxKind.ThisKeyword) {
        let kind = ownership(checker, checker.getTypeAtLocation(receiver), field);
        if (kind === "required" && ((options.untrustedRequired.has(field) && rootedAtParameter(checker, receiver))
          || typedRequiredField(field, checker.getTypeAtLocation(receiver)))) kind = "required-input";
        if (kind !== "required" && !isGuarded(node, receiver, field, options)) {
          add(node, "proto-read", field, { ownership: kind, receiver: siteText(receiver) });
        }
      }
    }
    // rules[kind], tenantTokens[token], map[x.scope], binding[field] (field: "orgId" | "ownerId" | ...)
    if (ts.isElementAccessExpression(node) && stringKey(node.argumentExpression) === undefined
      && !ts.isNumericLiteral(node.argumentExpression) && isWriteTarget(node) === undefined) {
      const receiverType = checker.getTypeAtLocation(node.expression);
      const apparent = checker.getApparentType(receiverType);
      const keyType = checker.getTypeAtLocation(node.argumentExpression);
      const keyParts = keyType.isUnion() ? keyType.types : [keyType];
      const literals = keyParts.every((part) => part.isStringLiteral()) ? keyParts.map((part) => part.value) : [];
      const indexed = literals.length === 0 && !checker.isArrayLikeType(apparent) && checker.getIndexInfosOfType(apparent)
        .some((info) => (info.keyType.flags & ts.TypeFlags.String) !== 0);
      const weakLiteral = literals.some((literal) => ownership(checker, receiverType, literal) !== "required");
      const named = options.indexMaps.has(lastName(node.expression) ?? "") || isSensitiveRead(node.argumentExpression, options)
        || literals.some((literal) => options.fields.has(literal));
      if ((indexed || weakLiteral) && named && !isNullPrototypeReceiver(checker, node.expression, options)
        && !isGuarded(node, node.expression, null, options)) {
        // Sorted: the checker orders a union's literals by when it created each literal type, which an edit anywhere in the
        // program can change, and the label is part of the baseline key (P-POLL B2.2).
        const field = literals.find((literal) => options.fields.has(literal)) !== undefined ? literals.filter((literal) => options.fields.has(literal)).sort().join("|")
          : lastName(node.expression) ?? "<computed>";
        add(node, "proto-index", field, { key: siteText(node.argumentExpression), ownership: indexed ? "index" : "optional" });
      }
    }
    // const { orgId } = x;  ({ scope = "agent" }) => ...  (not from a null-prototype value: it has no inherited field)
    if (ts.isObjectBindingPattern(node) && !(ts.isVariableDeclaration(node.parent) && node.parent.initializer !== undefined
      && isNullPrototypeReceiver(checker, node.parent.initializer, options))) {
      const source = bindingSourceType(checker, node);
      for (const element of node.elements) {
        if (element.dotDotDotToken !== undefined) continue;
        const key = element.propertyName !== undefined ? element.propertyName.getText() : element.name.getText();
        if (!options.fields.has(key) && !typedField(key, source)) continue;
        let kind = source === undefined ? "untyped" : ownership(checker, source, key);
        if (kind === "required" && ((options.untrustedRequired.has(key) && ts.isParameter(node.parent))
          || typedRequiredField(key, source))) kind = "required-input";
        if (kind !== "required") add(element, "proto-destructure", key, { ownership: kind });
      }
    }
    // "orgId" in x
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword) {
      const key = stringKey(node.left);
      if (key !== undefined && options.fields.has(key) && !isNullPrototypeReceiver(checker, node.right, options)) {
        add(node, "proto-in", key);
      }
    }
    // out[key] = value into a plain {} in keying code
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isElementAccessExpression(node.left)
      && stringKey(node.left.argumentExpression) === undefined && !ts.isNumericLiteral(node.left.argumentExpression)
      && keying(node) && isPlainObjectReceiver(checker, node.left.expression)) {
      add(node.left, "proto-canonicalize", "<any>", { receiver: siteText(node.left.expression) });
    }
    // JSON.stringify(object) in keying code (not in an error message, not after the object branch returned)
    if (ts.isCallExpression(node) && calleeText(node) === "JSON.stringify" && node.arguments.length >= 1 && keying(node)) {
      const argument = node.arguments[0];
      if (!isPrimitiveType(checker.getTypeAtLocation(argument)) && !isNullPrototypeReceiver(checker, argument, options)
        && !inErrorMessage(node) && !narrowedToNonObject(node, argument)) {
        add(node, "json-key", "toJSON");
      }
    }
    // re.test(id), s.replace(SECRET, "***"), options.allow.test(id): a method RegExp.prototype can be made to answer
    const decision = regExpDecision(checker, node, options);
    if (decision !== undefined) add(node, "regexp-decision", decision.kind, { pattern: decision.pattern });
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

/** True when `type`, or one part of its union or intersection, is written with one of `names` (an interface or alias). */
function hasNamedType(checker, type, names) {
  const parts = type.isUnion() || type.isIntersection() ? type.types : [type];
  return parts.some((part) => {
    if (part !== type && (part.isUnion() || part.isIntersection())) return hasNamedType(checker, part, names);
    const text = checker.typeToString(part, undefined, ts.TypeFormatFlags.NoTruncation);
    return [...names].some((name) => new RegExp(`\\b${name}\\b`, "u").test(text));
  });
}

/** Stable identity of a finding for the baseline: survives line moves, goes stale when the site changes. */
export function findingKey(finding) {
  return [finding.file, finding.fn, finding.category, finding.field, finding.site].join("\u0000");
}
