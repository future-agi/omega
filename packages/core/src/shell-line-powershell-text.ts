/** PowerShell takes the typographic quotes for the plain ones. */
const DOUBLE = /["\u201c-\u201e]/u;
const SINGLE = /['\u2018-\u201b]/u;
/** After a backtick these stand for a sign such as a tab or a line break, which is text wherever it stands. Of `e` and `u` only PowerShell 7 knows that. */
const CONTROL = /[0abfnrtv]/u;
/** What a statement of the language starts with. Behind it stand a condition or a block, not the words of a command. */
const KEYWORD =
  /(?:(?:if|elseif|while|until|for|foreach|switch)(?=\s*(?:-\w+\s*)*\()|(?:else|try|finally|do|begin|process|end|dynamicparam|default|data)(?=\s*\{)|(?:catch|trap)(?=\s*[[{])|param(?=\s*\()|(?:function|filter)(?=\s+[\w:-]+\s*[({]))/iuy;
/** These hand on what the command behind them gives. */
const HANDS_ON = /(?:return|throw|exit)(?![\w-])/iuy;
const IN = /in(?=\s)/iuy;
const NUMBER = /^(?:0x[\da-f]+|\d[\d.]*(?:[+*/%-][\d.+*/%-]*)?(?:[dl]|[kmgtp]b)?)$/iu;
const WORD = /[^\s;|&(){}"'`,#]{1,64}/uy;
/** `u{…}` behind a backtick is a sign by its number in PowerShell 7. */
const BY_NUMBER = /u\{[\da-f]{1,6}\}/iuy;
const VARIABLE_IN_BRACES = /\$\{[^}\n]{0,200}\}/uy;
const RUNS_TEXT = /(?:iex|invoke-expression)(?:\s+-command)?\s+(?=["'\u2018-\u201e@])/iuy;
const TEXT_IS_RUN = /\s*\|\s*(?:iex|invoke-expression)(?![\w-])/iuy;
/** How deep a text that is run may hold another one that is read as well. */
const MAX_TEXTS = 8;

interface Place {
  /** A string, a here-string, a bracket, a block or a hash table. */
  readonly kind: "string" | "here" | "(" | "{" | "@{";
  /** Whether the statement around it may still be an assignment, and whether it is a value. */
  readonly target: boolean;
  readonly value: boolean;
  /** A string that begins a word. */
  readonly whole?: boolean;
  /** The bracket of a `foreach`, whose `in` a command may follow. */
  readonly each?: boolean;
}

/**
 * Write a line the way the shell lexer reads the commands PowerShell runs of it: PowerShell's escape sign is the
 * backtick, a backslash is an ordinary sign, and quotes are doubled to stand for themselves. A comment is left out. Where
 * a statement starts, PowerShell takes a word for a command, and a quote, a variable, a number or a bracket for a value:
 * a value is written behind a `:`, which does nothing in a shell, and a block or an assigned command on a line of its own.
 *
 * @param text - The line as given to PowerShell.
 * @returns `line` for the shell lexer. It is only for finding commands: a sign written by its escape is shown as a space.
 *   `open` says that a string or a comment has no end: PowerShell reads a line to its end first and runs nothing of that one.
 */
export function powerShellAsShellLine(text: string, depth = 0): { line: string; open: boolean } {
  const written: string[] = [];
  /** The sign written last: a `#` starts a comment only at the start of a word. */
  let last = "";
  const write = (shell: string): void => {
    written.push(shell);
    last = shell.at(-1) ?? last;
  };
  let endless = false;
  const open: Place[] = [];
  /** A statement or a command of a pipeline starts here. */
  let start = true;
  /** Behind `&` or `.` a string or a variable names the command. */
  let called = false;
  /** The statement began with a value that a `=` may set. */
  let target = false;
  /** The statement is a value: a `#` anywhere in it starts a comment. */
  let value = false;
  /** The sign before closed a string that began a word: a `#` starts a comment there too. */
  let closed = false;
  /** The word began with a variable, and a property or an index of it followed: behind that a `#` starts a comment too. */
  let variable = false;
  let part = false;
  let each = false;
  const enter = (kind: Place["kind"]): void => {
    open.push({ kind, target, value, each: kind === "(" && each });
    target = kind === "@{";
    start = kind !== "@{";
    called = value = each = false;
  };
  const leave = (): Place => {
    const place = open.pop()!;
    ({ target, value } = place);
    return place;
  };
  const next = (separator: string): void => {
    const inTable = open.at(-1)?.kind === "@{";
    write(inTable ? "\n: " : separator);
    start = !inTable;
    called = value = false;
    target = inTable;
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    const after = text[i + 1] ?? "";
    const top = open.at(-1)?.kind;
    const quoted = top === "string" || top === "here";
    const behindString = closed;
    closed = false;
    if (char === "`") {
      i += 1;
      const number = at(BY_NUMBER, text, i);
      if (!quoted && after === "\r" && text[i + 1] === "\n" && /\S/u.test(last)) continue; // in a word it is for the first of the two signs
      if (after === "\n" || after === "\r") write(quoted ? after : "\\\n");
      else {
        const sign = number === "" ? after : byNumber(number);
        if (number === "" && CONTROL.test(after)) write(quoted ? " " : "' '");
        else if (sign !== "") write(quoted ? (sign === "$" ? "\\$" : textSign(sign)) : `\\${sign}`);
        if (number !== "") i += number.length - 1;
        if (!quoted) start = called = false;
      }
      if (after === "\r" && text[i + 1] === "\n") i += 1;
      continue;
    }
    if (quoted) {
      if (char === "$" && after === "(") {
        write("$(");
        enter("(");
        i += 1;
      } else if (top === "here") {
        if (char === "\n" && DOUBLE.test(after) && text[i + 2] === "@") {
          write('"');
          closed = leave().whole === true;
          i += 2;
        } else write(textSign(char));
      } else if (!DOUBLE.test(char)) write(textSign(char));
      else if (DOUBLE.test(after)) {
        write('\\"');
        i += 1;
      } else {
        write('"');
        closed = leave().whole === true;
      }
      continue;
    }
    if (char === "<" && after === "#") {
      const end = text.indexOf("#>", i + 2);
      write(" ");
      endless ||= end < 0;
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const atWord = last === "" || /[\s;|&(){},]/u.test(last);
    if (atWord) {
      variable = char === "$";
      part = false;
    } else if (char !== "#") {
      if (!/[\w.:[\]]/u.test(char) || (last === "]" && /\w/u.test(char))) variable = part = false;
      else if (variable && (char === "." || char === "[" || (char === ":" && last === ":")))
        part = true;
    }
    if (char === "#" && (atWord || value || behindString || part)) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i += 1;
      continue;
    }
    if (start && !/[\s;|)}]/u.test(char) && !(char === "&" && after === "&")) {
      if (char === "&" || (char === "." && /["'\u2018-\u201e$({&\s]/u.test(after))) {
        write(" ");
        called = true;
        continue;
      }
      const keyword = called ? "" : at(HANDS_ON, text, i);
      if (keyword !== "") {
        i += keyword.length - 1;
        continue;
      }
      if (!called) {
        const run = textThatIsRun(text, i, depth);
        if (run !== undefined) {
          write(`\n${run.line}\n: `);
          start = false;
          i = run.end - 1;
          continue;
        }
      }
      const language = called ? "" : at(KEYWORD, text, i);
      if (language !== "") {
        write(":");
        start = false;
        each = /^foreach$/iu.test(language);
        i += language.length - 1;
        continue;
      }
      if (char === "(" || char === "{") {
        start = false; // the bracket or the block below sets it again
      } else if (char === "@" && after === "(") {
        continue; // the commands of a list are those of the bracket: with the `@` the lexer may take it for a pattern
      } else {
        const word = at(WORD, text, i);
        if ((char === "%" || char === "?") && word === char) {
          write(char === "%" ? "ForEach-Object" : "Where-Object");
          start = called = false;
          continue;
        }
        if (!called && (/["'\u2018-\u201e$[@!,<+-]/u.test(char) || NUMBER.test(word))) {
          write(": ");
          target = char === "$" || char === "[";
          value = true;
        }
        start = called = false;
      }
    }
    const hereString =
      char === "@" ? /^@(["'\u2018-\u201e])[ \t]*\r?\n/u.exec(text.slice(i, i + 200)) : null;
    if (hereString !== null && DOUBLE.test(hereString[1]!)) {
      write('"');
      open.push({ kind: "here", target, value, whole: atWord });
      i += hereString[0].length - 2; // its line break may start the end
    } else if (hereString !== null) {
      const from = i + hereString[0].length - 1;
      const end = text.slice(from).search(/\n['\u2018-\u201b]@/u);
      write("''");
      endless ||= end < 0;
      closed = atWord;
      i = end < 0 ? text.length : from + end + 2;
    } else if (SINGLE.test(char)) {
      write("'");
      for (
        i += 1;
        i < text.length && (!SINGLE.test(text[i]!) || SINGLE.test(text[i + 1] ?? ""));
        i += 1
      ) {
        if (SINGLE.test(text[i]!)) i += 1;
        else write(text[i]!);
      }
      if (i < text.length) write("'");
      else endless = true;
      closed = atWord;
    } else if (DOUBLE.test(char)) {
      write('"');
      open.push({ kind: "string", target, value, whole: atWord });
    } else if (char === "$" && after === "{") {
      const braces = at(VARIABLE_IN_BRACES, text, i);
      write(braces === "" ? char : braces);
      if (braces !== "") i += braces.length - 1;
    } else if (char === "=" && target && after !== "=") {
      write("\n");
      target = value = false;
      start = true;
    } else if (open.at(-1)?.each === true && /\s/u.test(last) && at(IN, text, i) !== "") {
      write("\n");
      open.push({ ...open.pop()!, each: false });
      value = false;
      start = true;
      i += 1;
    } else if (char === "(") {
      write(last === "(" ? " (" : "(");
      enter("(");
    } else if (char === ")") {
      if (top === "(") leave();
      write(")");
      start = false;
    } else if (char === "{") {
      if (last === "@") {
        write("{ ");
        enter("@{");
      } else {
        write("\n");
        enter("{");
      }
    } else if (char === "}") {
      const table = top === "@{";
      if (table || top === "{") leave();
      write(table ? " }" : "\n");
      start = !table;
    } else if (char === ";" || char === "\n") next(char);
    else if (char === "|" || (char === "&" && after === "&")) {
      write(after === char ? char + char : char);
      if (after === char) i += 1;
      start = true;
      target = value = false;
    } else {
      write(char === "\\" ? "\\\\" : char);
    }
  }
  return {
    line: written.join(""),
    open: endless || open.some(({ kind }) => kind === "string" || kind === "here"),
  };
}

/** A sign inside double quotes that the shell lexer is to take as text, but for the `$` of a variable. */
function textSign(char: string): string {
  return /["\\`]/u.test(char) ? `\\${char}` : char;
}

/** The sign that `u{…}` stands for. */
function byNumber(number: string): string {
  return String.fromCodePoint(Math.min(Number.parseInt(number.slice(2, -1), 16), 0x10ffff));
}

/** What `pattern` finds exactly at `place`. */
function at(pattern: RegExp, text: string, place: number): string {
  pattern.lastIndex = place;
  return pattern.exec(text)?.[0] ?? "";
}

/** A text without a variable or a command in it that PowerShell is told to run as commands: `iex '…'` or `'…' | iex`. */
function textThatIsRun(
  text: string,
  place: number,
  depth: number,
): { line: string; end: number } | undefined {
  const behind = at(RUNS_TEXT, text, place);
  const given =
    behind !== "" || /["'\u2018-\u201e@]/u.test(text[place]!)
      ? plainText(text, place + behind.length)
      : undefined;
  if (given === undefined || (behind === "" && at(TEXT_IS_RUN, text, given.end) === ""))
    return undefined;
  if (depth >= MAX_TEXTS) return { line: given.content, end: given.end };
  const inner = powerShellAsShellLine(given.content, depth + 1);
  return { line: inner.open ? "" : inner.line, end: given.end };
}

/** The content of the string at `place`, when nothing in it is filled in, and the place behind it. */
function plainText(text: string, place: number): { content: string; end: number } | undefined {
  const here = /^@(["'\u2018-\u201e])[ \t]*\r?\n/u.exec(text.slice(place, place + 200));
  const quote = here === null ? (text[place] ?? "") : here[1]!;
  const double = DOUBLE.test(quote);
  if (!double && !SINGLE.test(quote)) return undefined;
  const ends = double ? DOUBLE : SINGLE;
  const content: string[] = [];
  for (let i = place + (here === null ? 1 : here[0].length); i < text.length; i += 1) {
    const char = text[i]!;
    const after = text[i + 1] ?? "";
    if (here !== null && char === "\n" && ends.test(after) && text[i + 2] === "@")
      return { content: content.join(""), end: i + 3 };
    if (here === null && ends.test(char)) {
      if (!ends.test(after)) return { content: content.join(""), end: i + 1 };
      content.push(char);
      i += 1;
    } else if (double && char === "`") {
      const number = at(BY_NUMBER, text, i + 1);
      content.push(number !== "" ? byNumber(number) : CONTROL.test(after) ? " " : after);
      i += Math.max(1, number.length);
    } else if (double && char === "$" && /[\w({?$^:]/u.test(after)) return undefined;
    else content.push(char);
  }
  return undefined;
}
