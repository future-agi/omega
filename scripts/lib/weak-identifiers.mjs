// Finds strings built from the wall clock or Math.random alone: the shape of an identifier that collides
// when two processes (or two calls in one millisecond) make one, and that an observer can predict.
//
// It parses each file with the TypeScript compiler, so it sees `${Date.now()}`, `"x-" + Date.now()`,
// `Math.random().toString(36)`, an injected `clock().toString(36)`, a numeric `id: Date.now()`, and a
// `const at = Date.now()` later spliced into a template. A construction that also calls a cryptographic
// source (randomUUID, randomBytes, getRandomValues or one of Omega's createId helpers) is not built from
// the clock alone and is not reported. A clock value that stays a number (a deadline, a duration, a
// jitter, a comparison) is not reported either. Code a module ships as text (a page's <script> in a
// template literal, a generated app's source string) is parsed and scanned the same way.

import ts from "typescript";

const CLOCK_CALLEES = new Set(["clock", "now", "nowMs", "currentTime"]);
const CRYPTO_CALLEES = new Set([
  "randomUUID", "randomBytes", "randomInt", "getRandomValues", "createId", "createBoundedId", "createPrefixedIdentifier",
  "createIdentifierSuffix", "createBoundedPrefixedIdentifier", "createSdkUuid"
]);
const SCALING_OPERATORS = new Set([
  ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.BarToken,
  ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.CaretToken, ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken
]);
const TO_STRING_METHODS = new Set(["toString", "toISOString", "toJSON", "toFixed", "toPrecision", "toLocaleString"]);
const STRING_METHODS = new Set([
  "slice", "substring", "substr", "padStart", "padEnd", "toUpperCase", "toLowerCase", "replace", "replaceAll", "trim",
  "concat", "repeat"
]);
const NUMERIC_WRAPPERS = new Set(["floor", "round", "ceil", "trunc", "abs"]);
const IDENTIFIER_NAME = /^(?:id|key|nonce|token|uid|uuid)$|(?:Id|ID|_id|Key|_key|Nonce|Token|Uid)$/u;

/** The name of a call that reads the clock or Math.random, or undefined for any other expression. */
export function entropySource(node) {
  if (ts.isNewExpression(node) && node.expression.getText() === "Date" && (node.arguments?.length ?? 0) === 0) {
    return "new Date()";
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.PlusToken && ts.isNewExpression(node.operand)
    && node.operand.expression.getText() === "Date") return "+new Date()";
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  const text = callee.getText().replace(/\s+/gu, "");
  if (text === "Date.now" || text === "Math.random" || text === "performance.now" || text === "process.hrtime"
    || text === "process.hrtime.bigint") return `${text}()`;
  if (ts.isPropertyAccessExpression(callee) && node.arguments.length === 0 && callee.name.text === "getTime") return "getTime()";
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
  if (name !== undefined && CLOCK_CALLEES.has(name) && node.arguments.length === 0) return `${text}()`;
  return undefined;
}

function isStringExpression(node) {
  let inner = node;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) || ts.isTemplateExpression(inner)) return true;
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStringExpression(inner.left) || isStringExpression(inner.right);
  }
  if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
    const method = inner.expression.name.text;
    return TO_STRING_METHODS.has(method) || STRING_METHODS.has(method) || method === "join";
  }
  return false;
}

/** The name a value is stored under, when that name says it is an identifier (`id`, `runId`, `key`, ...). */
function identifierName(parent, node) {
  let name;
  if ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent))
    && parent.initializer === node) name = parent.name;
  else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node) {
    name = ts.isPropertyAccessExpression(parent.left) ? parent.left.name : parent.left;
  } else if (ts.isParameter(parent) && parent.initializer === node) name = parent.name;
  if (name === undefined) return undefined;
  const text = ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name) ? name.text : undefined;
  return text !== undefined && IDENTIFIER_NAME.test(text.replace(/^#/u, "")) ? text : undefined;
}

/**
 * Follow a clock or random value up through the expressions that only reshape it (scaling, rounding,
 * conversion, slicing, concatenation, template splicing) and return the outermost expression that holds
 * it. It is an identifier when it was radix-encoded (`toString(36)`), spliced into a template or
 * concatenated with text, or stored under an identifier-like name. A plain timestamp value
 * (`new Date().toISOString()`, `String(Date.now())`) or a number (a deadline, a duration, a jitter) is
 * not. Returns undefined when the value is not used as an identifier.
 */
export function identifierSink(start) {
  let node = start;
  let isString = false;
  let built = false;
  for (;;) {
    const parent = node.parent;
    if (parent === undefined) break;
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)
      || ts.isSatisfiesExpression?.(parent) || (ts.isElementAccessExpression(parent) && parent.expression === node)) {
      node = parent;
      continue;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isCallExpression(parent.parent)
      && parent.parent.expression === parent) {
      const method = parent.name.text;
      if (TO_STRING_METHODS.has(method)) {
        isString = true;
        if (method === "toString" && parent.parent.arguments.length === 1) built = true;
      }
      else if (!STRING_METHODS.has(method)) break;
      node = parent.parent;
      continue;
    }
    if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
      const callee = parent.expression.getText();
      if (callee === "String") {
        isString = true;
        node = parent;
        continue;
      }
      const math = ts.isPropertyAccessExpression(parent.expression) && parent.expression.expression.getText() === "Math"
        ? parent.expression.name.text : undefined;
      if (math !== undefined && NUMERIC_WRAPPERS.has(math)) {
        node = parent;
        continue;
      }
      break;
    }
    if (ts.isArrayLiteralExpression(parent) && ts.isPropertyAccessExpression(parent.parent)
      && parent.parent.name.text === "join" && ts.isCallExpression(parent.parent.parent)) {
      isString = true;
      built = true;
      node = parent.parent.parent;
      continue;
    }
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      if (operator === ts.SyntaxKind.PlusToken) {
        const other = parent.left === node ? parent.right : parent.left;
        if (isString || isStringExpression(other)) {
          isString = true;
          built = true;
        }
        node = parent;
        continue;
      }
      if (!isString && SCALING_OPERATORS.has(operator)) {
        node = parent;
        continue;
      }
      break;
    }
    if (ts.isTemplateSpan(parent)) {
      isString = true;
      built = true;
      node = parent.parent;
      continue;
    }
    break;
  }
  if (built) return { kind: "built string", node };
  const parent = node.parent;
  const name = parent === undefined ? undefined : identifierName(parent, node);
  return name === undefined ? undefined : { kind: `${isString ? "string" : "number"} stored as ${name}`, node };
}

/** True when the expression also calls a cryptographic source, so it is not built from the clock alone. */
export function hasCryptoComponent(node) {
  let found = false;
  const visit = (child) => {
    if (found) return;
    if (ts.isCallExpression(child)) {
      const callee = child.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      if (name !== undefined && CRYPTO_CALLEES.has(name)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** A variable whose initialiser is a clock or random value that is still a number. */
function numericBinding(source) {
  let node = source;
  while (node.parent !== undefined && (ts.isParenthesizedExpression(node.parent)
    || (ts.isCallExpression(node.parent) && node.parent.arguments.includes(node)
      && /^Math\.(?:floor|round|ceil|trunc)$/u.test(node.parent.expression.getText()))
    || (ts.isBinaryExpression(node.parent) && SCALING_OPERATORS.has(node.parent.operatorToken.kind)))) node = node.parent;
  const declaration = node.parent;
  if (declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer === node
    && ts.isIdentifier(declaration.name)) return declaration;
  return undefined;
}

/** The normalised source text of a finding, which an exemption names so it survives line moves. */
export function siteText(node) {
  return node.getText().replace(/\s+/gu, " ").trim().slice(0, 240);
}

function scriptKind(file) {
  if (/\.tsx$/u.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/u.test(file)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/u.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

// Code a module ships as text (a page's <script> in a template literal, a generated app's source) runs
// in a browser, not here, so the AST above never sees it. A string or template literal that names a
// clock or random source is parsed as code and scanned with the same rules.
const EMBEDDED_ENTROPY = /\b(?:Math\.random|Date\.now|performance\.now)\s*\(|\.getTime\s*\(\s*\)/u;
const MAX_EMBEDDED_DEPTH = 2;

/** A literal's text with each `${...}` substitution replaced by `0`, or undefined for any other node. */
function embeddedText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => `0${span.literal.text}`).join("");
  return undefined;
}

/** The code in embedded text: each <script> body of an HTML page (with its line offset), or the whole text. */
function embeddedSources(text) {
  const scripts = [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)];
  if (scripts.length === 0) return [{ code: text, lineOffset: 0 }];
  return scripts.map((match) => {
    const start = match.index + match[0].indexOf(">") + 1;
    return { code: match[1], lineOffset: text.slice(0, start).split("\n").length - 1 };
  });
}

/** Every identifier built from the clock or Math.random alone in one file's source text. */
export function scanSource(file, text, depth = 0) {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, depth > 0 ? ts.ScriptKind.JS : scriptKind(file));
  const bySink = new Map();
  const numeric = new Map();
  const embedded = [];
  const record = (source, sink) => {
    if (hasCryptoComponent(sink.node)) return;
    const key = `${sink.node.getStart()}:${sink.node.getEnd()}`;
    const existing = bySink.get(key);
    if (existing !== undefined) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return;
    }
    const { line } = sourceFile.getLineAndCharacterOfPosition(sink.node.getStart());
    bySink.set(key, { file, line: line + 1, sources: [source], kind: sink.kind, site: siteText(sink.node) });
  };
  const visitSources = (node) => {
    const code = depth < MAX_EMBEDDED_DEPTH ? embeddedText(node) : undefined;
    if (code !== undefined && EMBEDDED_ENTROPY.test(code)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
      for (const { code: script, lineOffset } of embeddedSources(code)) {
        for (const inner of scanSource(file, script, depth + 1)) {
          const kind = inner.kind.startsWith("embedded ") ? inner.kind : `embedded ${inner.kind}`;
          embedded.push({ ...inner, line: line + lineOffset + inner.line, kind });
        }
      }
    }
    const source = entropySource(node);
    if (source !== undefined) {
      const sink = identifierSink(node);
      if (sink !== undefined) record(source, sink);
      else {
        const binding = numericBinding(node);
        if (binding !== undefined) numeric.set(binding.name.text, { source, binding });
      }
    }
    ts.forEachChild(node, visitSources);
  };
  visitSources(sourceFile);
  if (numeric.size > 0) {
    const visitUses = (node) => {
      if (ts.isIdentifier(node) && numeric.has(node.text)) {
        const { source, binding } = numeric.get(node.text);
        const parent = node.parent;
        const isReference = parent !== binding && !(ts.isPropertyAccessExpression(parent) && parent.name === node)
          && !(ts.isPropertyAssignment(parent) && parent.name === node) && !ts.isBindingElement(parent)
          && !ts.isShorthandPropertyAssignment(parent);
        if (isReference) {
          const sink = identifierSink(node);
          if (sink !== undefined) record(`${node.text} = ${source}`, sink);
        }
      }
      ts.forEachChild(node, visitUses);
    };
    visitUses(sourceFile);
  }
  return [...bySink.values(), ...embedded].sort((a, b) => a.line - b.line);
}
