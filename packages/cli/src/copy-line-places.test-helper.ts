import ts from "typescript";

/**
 * The programs whose name begins a command that Omega shows; and a value right behind a backtick with more behind it, as in
 * `${name} ${branch}`: there the command itself is put together. And `--session` where a sentence names the option alone.
 */
const PROGRAM =
  /(?:^|[\s`'"(:/])(?:omega|ollama|npm|pnpm|npx|brew|git|gh|docker|gcloud|curl|setx|export|unset|cd|chmod|sudo|source)(?= )|`\uE000(?= )|(?<=^|[\s(])--session(?= )/gu;
/** A word that a command can have before a value: a subcommand, an option, a placeholder, plain text. */
const COMMAND_WORD = /^(?:--?[A-Za-z][\w-]*=?|<[^>]*>|\[[^\]]*\]|[\w./:@=|-]+)$/u;
const SAFE_CALL = new Set([
  "chatToCopy",
  "wordToCopy",
  "variableToCopy",
  "quotedToCopy",
  "argumentToCopy",
  "jsonToCopy",
]);
/** Stands for a value in the text of a string that is put together. */
const VALUE = "\uE000";

/** The text of a string that is put together, with {@link VALUE} for each value, and those values. */
function pieces(node: ts.Expression): { text: string; values: ts.Expression[] } | undefined {
  if (ts.isParenthesizedExpression(node)) return pieces(node.expression);
  if (ts.isStringLiteralLike(node)) return { text: node.text, values: [] };
  if (ts.isArrayLiteralExpression(node)) return listed(node);
  if (ts.isTemplateExpression(node))
    return {
      text: node.head.text + node.templateSpans.map((span) => VALUE + span.literal.text).join(""),
      values: node.templateSpans.map((span) => span.expression),
    };
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.PlusToken)
    return undefined;
  const [left, right] = [pieces(node.left), pieces(node.right)];
  if (left === undefined && right === undefined) return undefined;
  const value = (side: ts.Expression) => ({ text: VALUE, values: [side] });
  const [a, b] = [left ?? value(node.left), right ?? value(node.right)];
  return { text: a.text + b.text, values: [...a.values, ...b.values] };
}

/** The text of an element as the page or the screen shows it, `<code>omega deploy --name {name}</code>`; another element inside ends it. */
function shown(node: ts.JsxElement | ts.JsxFragment): { text: string; values: ts.Expression[] } {
  const parts = node.children.map((child) => {
    if (ts.isJsxText(child)) return { text: child.text.replace(/\s+/gu, " "), values: [] };
    if (!ts.isJsxExpression(child) || child.expression === undefined)
      return { text: "\n", values: [] };
    return pieces(child.expression) ?? { text: VALUE, values: [child.expression] };
  });
  return {
    text: parts.map(({ text }) => text).join(""),
    values: parts.flatMap(({ values }) => values),
  };
}

/** The words of a list that begins with a command, `["omega mcp add", name, ...flags]`, as one text. */
function listed(node: ts.ArrayLiteralExpression): ReturnType<typeof pieces> {
  const [first, ...others] = node.elements;
  if (first === undefined || !ts.isStringLiteralLike(first)) return undefined;
  if (`${first.text} `.search(PROGRAM) !== 0) return undefined;
  const words = others.map((one) => pieces(one) ?? { text: VALUE, values: [one] });
  return {
    text: [first.text, ...words.map(({ text }) => text)].join(" "),
    values: words.flatMap(({ values }) => values),
  };
}

/** Whether every text that `node` can give went through copy-line.ts, or is written in the source. */
function isSafe(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return isSafe(node.expression);
  if (ts.isStringLiteralLike(node)) return true;
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
  )
    return isSafe(node.left) && isSafe(node.right);
  if (ts.isConditionalExpression(node)) return isSafe(node.whenTrue) && isSafe(node.whenFalse);
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((s) => isSafe(s.expression));
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    SAFE_CALL.has(node.expression.text)
  );
}

/** The values in commands of a source file that did not go through copy-line.ts, each with its command. */
export function openValues(file: string, source: string): string[] {
  const found: string[] = [];
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    /x$/u.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const seen = new Set<ts.Expression>();
  const look = ({ text, values }: { text: string; values: ts.Expression[] }): void => {
    for (const program of text.matchAll(PROGRAM)) {
      const start = program.index + program[0].length;
      const command = /^[^\n`]*/u.exec(text.slice(start))![0];
      let words = 0;
      let at = start;
      for (const word of command.split(" ").slice(1)) {
        at += 1;
        const first = [...text.slice(0, at)].filter((c) => c === VALUE).length;
        at += word.length;
        const inside = [...word].filter((c) => c === VALUE).length;
        for (const value of values.slice(first, first + inside))
          if (!isSafe(value) && seen.size !== seen.add(value).size)
            found.push(
              `${program[0].trim()}${text.slice(start, at)} <- ${source.slice(value.getStart(tree), value.end)}`.replace(
                /\s+/gu,
                " ",
              ),
            );
        if (inside > 0) words = 0;
        else if (!COMMAND_WORD.test(word.replace(/^["']|["']$/gu, ""))) break;
        else words = word.startsWith("-") ? 0 : words + 1;
        // Four words in a row are a sentence.
        if (words > 3 || /[.,;:)]$/u.test(word)) break;
      }
    }
  };
  const visit = (node: ts.Node, inSum: boolean): void => {
    const sum = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
    if (!inSum && (sum || ts.isTemplateExpression(node) || ts.isArrayLiteralExpression(node))) {
      const text = pieces(node);
      if (text !== undefined) look(text);
    }
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) look(shown(node));
    ts.forEachChild(node, (child) =>
      visit(child, sum || (inSum && ts.isParenthesizedExpression(node))),
    );
  };
  visit(tree, false);
  return found;
}
