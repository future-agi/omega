// The modules a JavaScript, TypeScript or declaration file names, for every check that asks what a file imports.
//
// The file is parsed whole. TypeScript's quick look at a file (`ts.preProcessFile`) only scans it: it can take a quote
// or a backquote inside a regular expression for the start of a text, and then it reports none of the imports behind it.

import { createRequire } from "node:module";

const loadTypeScript = () => createRequire(import.meta.url)("typescript");

function scriptKind(file, ts) {
  if (/\.tsx$/iu.test(file)) return ts.ScriptKind.TSX;
  if (/\.[cm]?ts$/iu.test(file)) return ts.ScriptKind.TS;
  return /\.jsx$/iu.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
}

/**
 * Every module `text` names, in order, as `{ specifier, start, kind }`; `start` is the offset after the quote.
 *
 * `kind` is "import" for a static import, `export ... from`, `import x = require()`, `import()` as a call or a type, and
 * `require()`, and "ambient" for `declare module "..."`. The name of a call may stand in brackets or have a type beside it,
 * as in `import("x" as string)`. A name in a comment or in another text is not one. `file` says by its extension how to
 * parse the text.
 */
export function namedModules(text, file, ts = loadTypeScript()) {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    false,
    scriptKind(file, ts),
  );
  const found = [];
  const add = (literal, kind) => {
    if (literal !== undefined && ts.isStringLiteralLike(literal))
      found.push({ specifier: literal.text, start: literal.getStart(source) + 1, kind });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      add(node.moduleSpecifier, "import");
    else if (ts.isExternalModuleReference(node)) add(node.expression, "import");
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      add(node.argument.literal, "import");
    else if (ts.isModuleDeclaration(node)) add(node.name, "ambient");
    else if (ts.isCallExpression(node) && isLoad(node.expression, ts))
      add(bare(node.arguments[0], ts), "import");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found.sort((a, b) => a.start - b.start);
}

/** `import`, `require` or `module.require` in front of the brackets of a call. */
function isLoad(callee, ts) {
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (ts.isPropertyAccessExpression(callee))
    return (
      callee.name.text === "require" &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "module"
    );
  return ts.isIdentifier(callee) && callee.text === "require";
}

/** The value itself, without the brackets around it and the type beside it. */
function bare(expression, ts) {
  let inner = expression;
  while (
    inner !== undefined &&
    (ts.isParenthesizedExpression(inner) ||
      ts.isAsExpression(inner) ||
      ts.isSatisfiesExpression(inner) ||
      ts.isTypeAssertionExpression(inner) ||
      ts.isNonNullExpression(inner))
  )
    inner = inner.expression;
  return inner;
}
