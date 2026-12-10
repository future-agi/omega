/**
 * The names a statement of an API report declares as type parameters (fix round 6, finding 4).
 *
 * In `connect<ConnectOptions extends object>(options: ConnectOptions)` the name `ConnectOptions`
 * means the type parameter, not an interface of the report with the same name, so a literal that
 * became that name was not extracted into the interface (lib/api-inline-types.mjs refuses the lift).
 *
 * A `<` opens a type-parameter list, not type arguments, when:
 *   - its `>` is followed by `(`: a generic function, method, call or construct signature
 *     (`name<T>(`, `name?<T>(`, `<T>(`, `new <T>(`);
 *   - it follows the name a `class`, `interface` or `type` statement declares (`interface Box<T>`);
 *   - it follows no name at all (`: <T>(x: T) => T`, `= <T>(...`).
 * Type arguments (`Promise<ConnectOptions>`, `Map<string, T>`) follow a name and are followed by no
 * `(`, so they declare nothing. The reading errs towards finding a name (the lift is then refused and
 * the removals stand), never towards missing one.
 */

const IDENTIFIER = /^(?:(?:const|in|out)\s+)*([A-Za-z_$][\w$]*)/;
const DECLARED_NAME = /(?:^|[^\w$])(?:class|interface|type)\s+[A-Za-z_$][\w$]*\s*$/;
const OPEN = { "<": ">", "(": ")", "{": "}", "[": "]" };
const CLOSE = new Set([">", ")", "}", "]"]);

/** Index just past a string literal starting at `start`, or `start` when none starts there. */
function skipString(code, start) {
  const quote = code[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return start;
  for (let at = start + 1; at < code.length; at += 1) {
    if (code[at] === "\\") at += 1;
    else if (code[at] === quote) return at + 1;
  }
  return code.length;
}

/** The index of the `>` that closes the `<` at `open`, or -1. `=>` is an arrow, not a closer. */
function closingAngle(code, open) {
  const stack = ["<"];
  for (let at = open + 1; at < code.length; at += 1) {
    const skipped = skipString(code, at);
    if (skipped !== at) {
      at = skipped - 1;
      continue;
    }
    const char = code[at];
    if (char === ">" && code[at - 1] === "=") continue;
    if (OPEN[char]) stack.push(char);
    else if (CLOSE.has(char)) {
      if (OPEN[stack.pop()] !== char) return -1;
      if (stack.length === 0) return at;
    }
  }
  return -1;
}

/** The names declared at the top level of a type-parameter list's text (between `<` and `>`). */
function declaredNames(list) {
  const names = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at <= list.length; at += 1) {
    const char = list[at];
    if (at === list.length || (char === "," && depth === 0)) {
      const name = IDENTIFIER.exec(list.slice(start, at).trim())?.[1];
      if (name) names.push(name);
      start = at + 1;
    } else if (OPEN[char]) depth += 1;
    else if (CLOSE.has(char) && !(char === ">" && list[at - 1] === "=")) depth -= 1;
  }
  return names;
}

/** Every type-parameter name declared anywhere in `code` (a statement's code, lines joined by "\n"). */
export function typeParameterNames(code) {
  const names = new Set();
  for (let at = 0; at < code.length; at += 1) {
    const skipped = skipString(code, at);
    if (skipped !== at) {
      at = skipped - 1;
      continue;
    }
    if (code[at] !== "<") continue;
    const close = closingAngle(code, at);
    if (close === -1) continue;
    const before = code.slice(0, at);
    const opensList = /^\s*\(/.test(code.slice(close + 1)) || DECLARED_NAME.test(before) || !/[\w$]\s*$/.test(before);
    if (opensList) for (const name of declaredNames(code.slice(at + 1, close))) names.add(name);
  }
  return names;
}
