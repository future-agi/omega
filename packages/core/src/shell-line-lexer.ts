/**
 * @module shell-line-lexer
 *
 * The WORD layer of the shell-line guard (`shell-line-guard.ts`): split a bash command line into
 * words, operators and redirections with POSIX/bash quote semantics, so the guard sees what bash
 * will see rather than the raw characters the caller typed.
 *
 * Quote removal is exact and total: single quotes, double quotes, backslash escapes, ANSI-C
 * `$'…'` strings (decoded) and adjacent pieces joined into one word — `r''m`, `\rm`, `"r"m` and
 * `$'\x72m'` are all the word `rm`. Every piece keeps a `quoted` flag, because quoting decides what
 * bash does next: an unquoted `*` globs, a quoted one is a character.
 *
 * Expansions are NOT evaluated here. They are recorded as parts — `$NAME`, `${…}`, `$(…)` and
 * backticks (their bodies lexed recursively into tokens), `$((…))`, `<(…)` — for the expansion layer
 * (`shell-line-expand.ts`) to resolve against the exact environment bash will receive, or to report
 * as unresolvable.
 *
 * Anything this lexer cannot read with certainty (an unterminated quote, an unmatched `$(`, a
 * here-document with no terminator) is recorded in `anomalies`; the guard treats a line with any
 * anomaly as one it cannot resolve statically (fail closed: the approval gate must ask).
 */

export type ShellPart =
  | { readonly kind: "text"; readonly text: string; readonly quoted: boolean }
  /** `$NAME`, `${NAME}`, `$1`, `${10}`, `$@`, `$*`, `$#`, `$?`, `$$`, `$!`, `$-`, `$0`. */
  | { readonly kind: "param"; readonly name: string; readonly quoted: boolean }
  /** `${…}` with an operator (`${X:-y}`, `${#X}`, `${X/a/b}`, `${!X}`…): `text` is what is between the braces. */
  | { readonly kind: "complex-param"; readonly text: string; readonly nested: readonly (readonly ShellToken[])[]; readonly quoted: boolean }
  /** `$(…)` or `` `…` ``: its body, lexed. */
  | { readonly kind: "command-sub"; readonly body: readonly ShellToken[]; readonly quoted: boolean }
  /** `$((…))` or `$[…]`: the raw expression plus any substitutions inside it. */
  | { readonly kind: "arith"; readonly body: string; readonly nested: readonly (readonly ShellToken[])[]; readonly quoted: boolean }
  /** `<(…)` or `>(…)`. */
  | { readonly kind: "process-sub"; readonly body: readonly ShellToken[] };

export interface ShellWord {
  readonly kind: "word";
  readonly parts: readonly ShellPart[];
}

export interface ShellRedirect {
  readonly kind: "redirect";
  /** `<`, `>`, `>>`, `>|`, `<>`, `<&`, `>&`, `&>`, `&>>`, `<<`, `<<-`, `<<<`. */
  readonly op: string;
  readonly target?: ShellWord;
  /** Here-document body: text parts when the delimiter was quoted, otherwise parts with expansions. */
  readonly heredoc?: readonly ShellPart[];
  /** Where the here-document body sits in the line, `[start, end)`: set for a top-level redirect only. */
  readonly heredocSpan?: readonly [number, number];
}

export type ShellToken =
  | ShellWord
  | ShellRedirect
  /** `&&` `||` `;` `;;` `;&` `;;&` `|` `|&` `&` `(` `)` and `\n`. */
  | { readonly kind: "op"; readonly op: string }
  /** `(( … ))` arithmetic command. */
  | { readonly kind: "arith-command"; readonly body: string; readonly nested: readonly (readonly ShellToken[])[] };

export interface ShellLexResult {
  readonly tokens: readonly ShellToken[];
  readonly anomalies: readonly string[];
  /** A part of the line is nested deeper than {@link MAX_NESTING}. It was not read, nor what stands after it: `tokens` do not hold every command. */
  readonly unread: boolean;
  /** By the simpler rules of `lexShellLine(line, false, true)` a part of the line ends elsewhere, or holds another text: read it so as well. */
  readonly differs: boolean;
  /** The line holds a `$'…'` string with a code (`\0`, `\x2e`, `\u…`, `\c…`), which is read here as Bash 5 reads it; others that know `$'…'` may not. */
  readonly bashQuotes: boolean;
  /** The line has a file name pattern with a group, such as `@(a|b)`, written in it. */
  readonly groups: boolean;
  /**
   * Where each word of the line itself (not of a substitution) stands in it, and the target of each redirect: for a
   * here-document, where its text stands.
   */
  readonly spans: ReadonlyMap<ShellWord, readonly [start: number, end: number]>;
  /** The same for the words of its `$(…)` and `<(…)`. */
  readonly innerSpans: ReadonlyMap<ShellWord, readonly [start: number, end: number]>;
}

/** The part of a `''` or a `""` that the line writes in just these two characters. It is compared by identity: `$''` or an empty value never is it. */
export const EMPTY_QUOTES: ShellPart = Object.freeze({ kind: "text", text: "", quoted: true });

const MAX_NESTING = 16;
const TOO_DEEP = "nesting too deep";
/** Words of the shell itself after which a command starts, with the options of `time`. */
const BEFORE_A_COMMAND: ReadonlySet<string> = new Set(["{", "if", "then", "elif", "else", "while", "until", "do", "!", "time", "-p", "--", "coproc"]);
/** `!(…)` is a `!` and a subshell, or with `extglob` on a file name pattern. */
const NOT_OR_PATTERN = "a `!(…)` that is a command or a file name pattern";
const PLAIN_PARAM = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!\-])$/;
const REDIRECT_AT = /(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?(<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)/y;
const PARAM_AT = /[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!\-]/y;
const WORD_BREAK = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

/**
 * What only Bash reads as one thing, or as something of its own. Looked for in the line with its {@link joinedLines}. Where
 * the shells differ in the end of a `${…}` or of a here-document, the lexer says so itself (`anomalies`).
 */
export const BASH_ONLY_SYNTAX = /\[\[|\(\(|&>|\$['"[]|\+=|\]=|\{\w+\}[<>]|\bfunction\b/;

/** `text` without its `\⏎`, which a shell takes out before it reads a sign or a name (not in single quotes). */
export function joinedLines(text: string): string {
  return text.includes("\\\n") ? text.replace(/\\\n/g, "") : text;
}

/** A sign, a `$name` or the number before a `<` that a `\⏎` splits. The shells put it together again; this lexer does not. */
const SPLIT_SIGN = /\$(?:\\\n)+['"({[\w@*#?$!-]|\$\w+(?:\\\n)+\w|<(?:\\\n)+[<>&(-]|>(?:\\\n)+[>&|(]|&(?:\\\n)+[&>]|\|(?:\\\n)+[|&]|;(?:\\\n)+[;&]|\((?:\\\n)+\(|\d(?:\\\n)+\d*[<>]/;
const NAMED_DESCRIPTOR = /\{(?:\w|\\\n)+\}(?:\\\n)*[<>]/g;
function splitsASign(text: string): boolean {
  return text.includes("\\\n") && (SPLIT_SIGN.test(text) || [...text.matchAll(NAMED_DESCRIPTOR)].some(([sign]) => sign.includes("\\\n")));
}

/**
 * Lex a bash command line. Pure; never throws. `plainSh`: as dash and other plain `sh` split it, which know no `$'…'`, `$"…"`,
 * `$[…]`, `((…))`, `&>` and `{name}>`: `echo &>x CMD` is `echo` in the background, then CMD. `simple`: a `${…}`, a `$[…]`,
 * a `$'…'` and a here-document end by simpler rules, and a `(` ends the word before it, also in a file name pattern such as
 * `@(a|b)`. The guard reads a line both ways where they differ.
 */
export function lexShellLine(line: string, plainSh = false, simple = false): ShellLexResult {
  const lexer = new Lexer(line, 0, [], {}, { plainSh, simple, extglob: line.includes("extglob") });
  if (splitsASign(line)) lexer.anomalies.push(SPLIT);
  const tokens = lexer.list(false);
  const { unread, differs, groups, bashQuotes } = lexer.seen;
  return { tokens, anomalies: lexer.anomalies, unread: !simple && unread === true, differs: differs === true || groups === true, groups: groups === true, bashQuotes: bashQuotes === true, spans: lexer.spans, innerSpans: lexer.innerSpans };
}

const SPLIT = "a sign that goes on after a `\\` at the end of a line";
/** How a `'` between the braces of a `${…}` is read: as Bash does, without its `$'…'`, or as text, as others do in a `"…"`. */
type Quotes = "bash" | "plain" | "text";
const TRIMS = /^(?:\w+|[@*#?$!-])(?:\[\w+\])?[#%]/;

/** `pattern`, which is sticky, at `index` of `text`. */
function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

/** The end word of a here-document as it is compared with a line: its quotes are taken out, a `$` in it stays. */
function withoutQuotes(word: string): string {
  return word.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g, (_, single?: string, double?: string, escaped?: string) =>
    single ?? double?.replace(/\\([$`"\\])/g, "$1") ?? escaped ?? "");
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
  readonly redirect: { readonly target: ShellWord; heredoc?: readonly ShellPart[]; heredocSpan?: readonly [number, number] };
}

class Lexer {
  private i = 0;
  private pending: PendingHeredoc[] = [];
  readonly spans = new Map<ShellWord, readonly [number, number]>();
  readonly innerSpans = new Map<ShellWord, readonly [number, number]>();

  /**
   * `anomalies` is shared with every nested lexer, so one list reports the whole line; `closes`
   * ({@link arithmeticCloses}, filled on first use) with those that read the same text. `seen` is shared as `anomalies` is.
   * `scans`: it only looks for the end of something, so what stands inside is stepped over and not read.
   */
  constructor(
    private readonly src: string,
    private readonly depth: number,
    readonly anomalies: string[],
    private readonly closes: { of?: Int32Array } = {},
    readonly seen: { bashQuotes?: boolean; unread?: boolean; differs?: boolean; groups?: boolean; readonly plainSh?: boolean; readonly simple?: boolean; readonly extglob?: boolean } = {},
    private readonly scans = false
  ) {}

  /** A token list; with `closeParen`, stops after the `)` that closes a `$(`/`<(`. */
  list(closeParen: boolean): ShellToken[] {
    const tokens: ShellToken[] = [];
    let parens = 0;
    let cases = 0;
    let opener: ShellWord | undefined; // the last word after which a command starts, such as `then`
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if (ch === " " || ch === "\t") { this.i += 1; continue; }
      if (ch === "\\" && src[this.i + 1] === "\n") { this.i += 2; continue; }
      if (ch === "#") { while (this.i < src.length && src[this.i] !== "\n") this.i += 1; continue; }
      if (ch === "\n") { this.i += 1; tokens.push({ kind: "op", op: "\n" }); this.readHeredocBodies(); continue; }
      if (ch === ")") {
        this.i += 1;
        if (closeParen && parens === 0 && cases === 0) return tokens;
        if (parens > 0) parens -= 1;
        tokens.push({ kind: "op", op: ")" });
        continue;
      }
      if (ch === "(") {
        const arith = src[this.i + 1] === "(" && this.seen.plainSh !== true ? this.findArithmeticEnd(this.i + 2) : -1;
        if (arith >= 0) {
          const body = src.slice(this.i + 2, arith);
          this.i = arith + 2;
          tokens.push({ kind: "arith-command", body, nested: this.nestedIn(body) });
          continue;
        }
        this.i += 1;
        parens += 1;
        tokens.push({ kind: "op", op: "(" });
        continue;
      }
      const op = /^(?:;;&|;;|;&|;|&&|\|\||\|&|\|)/.exec(src.slice(this.i, this.i + 3))?.[0];
      if (op !== undefined) { this.i += op.length; tokens.push({ kind: "op", op }); continue; }
      if (ch === "&") {
        const both = this.seen.plainSh === true ? undefined : src.startsWith("&>>", this.i) ? "&>>" : src.startsWith("&>", this.i) ? "&>" : undefined;
        if (both !== undefined) { this.i += both.length; tokens.push(this.redirect(both)); continue; }
        this.i += 1;
        tokens.push({ kind: "op", op: "&" });
        continue;
      }
      const redirect = matchAt(REDIRECT_AT, src, this.i);
      if (redirect !== null && !(ch === "{" && this.seen.plainSh === true) && !((redirect[1] === "<" || redirect[1] === ">") && src[this.i + redirect[0].length] === "(")) {
        this.i += redirect[0].length;
        tokens.push(this.redirect(redirect[1]!));
        continue;
      }
      const start = this.i;
      const previous = tokens[tokens.length - 1];
      const startsCommand = previous === undefined || previous.kind === "op" || previous === opener;
      const word = this.word(startsCommand);
      this.spans.set(word, [start, this.i]);
      // `case … in pat)` inside `$(…)`: that `)` ends a pattern, not the substitution. Counted only at
      // a command position (first token, or after an operator), where `case`/`esac` are keywords.
      if (previous === undefined || previous.kind === "op") {
        const text = plainText(word);
        if (text === "case") cases += 1;
        if (text === "esac" && cases > 0) cases -= 1;
      }
      if (startsCommand && BEFORE_A_COMMAND.has(plainText(word) ?? "")) opener = word;
      tokens.push(word);
    }
    if (closeParen) this.anomalies.push("unterminated $( or <(");
    if (this.pending.length > 0) this.pending = [];
    return tokens;
  }

  private redirect(op: string): ShellRedirect {
    for (let split = false; ; this.i += split ? 2 : 1) {
      split = this.seen.simple !== true && this.src.startsWith("\\\n", this.i);
      if (split) this.seen.differs = true;
      else if (this.src[this.i] !== " " && this.src[this.i] !== "\t") break;
    }
    if (this.i >= this.src.length || WORD_BREAK.has(this.src[this.i]!)) {
      this.anomalies.push(`redirect ${op} has no target`);
      return { kind: "redirect", op };
    }
    const start = this.i;
    const target = this.word();
    this.spans.set(target, [start, this.i]);
    const result: { kind: "redirect"; op: string; target: ShellWord; heredoc?: readonly ShellPart[]; heredocSpan?: readonly [number, number] } = { kind: "redirect", op, target };
    if (op === "<<" || op === "<<-") {
      // The end word is not expanded: `<<E$x` ends at a line `E$x`, and only quotes in it keep the body as it is.
      const literal = target.parts.every((part) => part.kind === "text");
      const written = this.src.slice(start, this.i);
      const simple = { delimiter: target.parts.map((part) => (part.kind === "text" ? part.text : "")).join(""), quoted: target.parts.some((part) => part.kind !== "text" || part.quoted) };
      const exact = literal ? simple : { delimiter: withoutQuotes(written), quoted: /["'\\]/.test(written) };
      if (exact.delimiter !== simple.delimiter || exact.quoted !== simple.quoted || written.includes("\"\"")) this.seen.differs = true;
      if (!literal && this.seen.simple !== true && /["'\\]/.test(written)) {
        this.anomalies.push("a here-document that ends at a word with quotes and `$`");
        if (/[`({]|\$['"]/.test(written)) this.seen.unread = true; // where it ends is not known
      }
      this.pending.push({
        ...(this.seen.simple === true ? simple : exact),
        stripTabs: op === "<<-",
        redirect: result
      });
      result.heredoc = [];
    }
    return result;
  }

  private readHeredocBodies(): void {
    const pending = this.pending;
    this.pending = [];
    for (const doc of pending) {
      const lines: string[] = [];
      const start = this.i;
      let end = start;
      let closed = false;
      // A line that ends with `\` goes on in the next one. The shells do not agree on whether the end word may stand in such a line.
      let joined: string | undefined;
      while (this.i < this.src.length) {
        const newline = this.src.indexOf("\n", this.i);
        const raw = this.src.slice(this.i, newline < 0 ? this.src.length : newline);
        end = this.i;
        this.i = newline < 0 ? this.src.length : newline + 1;
        const lineText = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
        if (!doc.quoted && this.seen.simple !== true) {
          const whole = joined === undefined ? undefined : joined + raw;
          if (joined !== undefined && (lineText === doc.delimiter || [joined + lineText, whole].includes(doc.delimiter))) {
            this.anomalies.push("a here-document whose end word stands in a line that goes on");
            if (lineText !== doc.delimiter) this.seen.unread = true; // some shells end it here
          }
          joined = /(?:^|[^\\])(?:\\\\)*\\$/.test(raw) ? `${joined ?? ""}${lineText.slice(0, -1)}`.slice(0, doc.delimiter.length + 1) : undefined;
        }
        if (lineText === doc.delimiter) { closed = true; break; }
        lines.push(lineText);
      }
      if (this.depth === 0) doc.redirect.heredocSpan = [start, closed ? end : this.src.length];
      if (!closed && lines.length > 0) this.anomalies.push("unterminated here-document");
      this.spans.set(doc.redirect.target, [start, end]);
      const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      doc.redirect.heredoc = doc.quoted || this.scans ? [{ kind: "text", text: body, quoted: true }] : this.sub(body).expandingText(undefined);
    }
  }

  /**
   * One word: adjacent unquoted text, quoted strings and expansions, joined. A group such as `@(a|b)`, which Bash reads with
   * `extglob` on, is part of it, with the blanks and signs in it. `startsCommand`: it stands where a command starts.
   */
  private word(startsCommand = false): ShellWord {
    const parts: ShellPart[] = [];
    let text = "";
    let groups = 0;
    const flush = (): void => { if (text.length > 0) { parts.push({ kind: "text", text, quoted: false }); text = ""; } };
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if ((ch === "<" || ch === ">") && src[this.i + 1] === "(" && (groups > 0 || (parts.length === 0 && text.length === 0))) {
        flush();
        this.i += 2;
        parts.push({ kind: "process-sub", body: this.nestedList() });
        continue;
      }
      if (ch === "(" && (groups > 0 || (this.seen.plainSh !== true && this.seen.simple !== true && /[?*+@!]$/.test(text) && !(startsCommand && parts.length === 0 && this.opensNoGroup(text))))) { groups += 1; this.seen.groups = true; text += ch; this.i += 1; continue; }
      if (groups > 0 && WORD_BREAK.has(ch)) { if (ch === ")") groups -= 1; text += ch; this.i += 1; continue; }
      if (WORD_BREAK.has(ch)) break;
      if ((ch === "'" || ch === "\"") && src[this.i + 1] === ch) {
        const starts = parts.length === 0 && text.length === 0;
        flush();
        this.i += 2;
        if (ch === "'" || this.seen.simple !== true) parts.push(EMPTY_QUOTES);
        if (ch === "\"" && starts && /[<>\w\\]/.test(src[this.i] ?? "")) this.seen.differs = true;
        continue;
      }
      if (ch === "\\") {
        const next = src[this.i + 1];
        if (next === "\n") { this.i += 2; continue; }
        flush();
        parts.push({ kind: "text", text: next ?? "\\", quoted: true });
        this.i += next === undefined ? 1 : 2;
        continue;
      }
      if (ch === "'") { flush(); this.i += 1; parts.push({ kind: "text", text: this.until("'", "single quote"), quoted: true }); continue; }
      if (ch === "$" && src[this.i + 1] === "'" && this.seen.plainSh !== true) { flush(); this.i += 2; parts.push({ kind: "text", text: this.ansiC(), quoted: true }); continue; }
      if (ch === "\"" || (ch === "$" && src[this.i + 1] === "\"" && this.seen.plainSh !== true)) {
        flush();
        this.i += ch === "$" ? 2 : 1;
        const inner = this.expandingText("\"");
        parts.push(...(inner.length > 0 || this.seen.simple === true ? inner : [{ kind: "text" as const, text: "", quoted: true }])); // `""` is a word of its own, as `''` is
        continue;
      }
      if (ch === "`" || ch === "$") {
        const part = ch === "`" ? this.backquote(false) : this.dollar(false);
        if (part !== undefined) { flush(); parts.push(part); continue; }
      }
      text += ch;
      this.i += 1;
    }
    flush();
    if (groups > 0) this.anomalies.push("unterminated group in a file name pattern");
    return { kind: "word", parts };
  }

  /** Whether the `(` after `text`, where a command starts, is no part of the word: in `!(…)`, a `!` and a subshell, in `f+()`, a function, and in `a[1+(2)]=`. */
  private opensNoGroup(text: string): boolean {
    if (text === "!" && this.seen.extglob === true) this.anomalies.push(NOT_OR_PATTERN);
    return text === "!" || this.src[this.i + 1] === ")" || /^[A-Za-z_]\w*\[[^\]]*$/.test(text);
  }

  /**
   * Text where only `\`, `$` and backticks are special: a double-quoted string (`close` = `"`), a
   * here-document body or `${…}`/arithmetic contents (`close` undefined: to the end). Parts are quoted.
   */
  expandingText(close: string | undefined): ShellPart[] {
    const parts: ShellPart[] = [];
    let text = "";
    const flush = (): void => { if (text.length > 0) { parts.push({ kind: "text", text, quoted: true }); text = ""; } };
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if (close !== undefined && ch === close) { this.i += 1; flush(); return parts; }
      if (ch === "\\") {
        const next = src[this.i + 1];
        if (next === "\n" && close !== undefined) { this.i += 2; continue; }
        if (next !== undefined && "$`\"\\".includes(next) && (next !== "\"" || close === "\"")) { text += next; this.i += 2; continue; }
        text += ch;
        this.i += 1;
        continue;
      }
      if (ch === "`" || ch === "$") {
        const part = ch === "`" ? this.backquote(true) : this.dollar(true);
        if (part !== undefined) { flush(); parts.push(part); continue; }
      }
      text += ch;
      this.i += 1;
    }
    if (close !== undefined) this.anomalies.push("unterminated double quote");
    flush();
    return parts;
  }

  private dollar(quoted: boolean): ShellPart | undefined {
    const src = this.src;
    const next = src[this.i + 1];
    if (next === "(" && src[this.i + 2] === "(") {
      const end = this.findArithmeticEnd(this.i + 3, quoted);
      if (end >= 0) {
        const body = src.slice(this.i + 3, end);
        this.i = end + 2;
        return { kind: "arith", body, nested: this.nestedIn(body), quoted };
      }
    }
    if (next === "(") { this.i += 2; return { kind: "command-sub", body: this.nestedList(), quoted }; }
    if (next === "[" && this.seen.plainSh !== true) {
      const end = this.closeOf("]", this.i + 2, quoted);
      if (end < 0) { this.anomalies.push("unterminated $["); this.i = src.length; return { kind: "arith", body: "", nested: [], quoted }; }
      const body = src.slice(this.i + 2, end);
      this.i = end + 1;
      return { kind: "arith", body, nested: this.nestedIn(body), quoted };
    }
    if (next === "{") {
      const end = this.closeOf("}", this.i + 2, quoted);
      if (end < 0) { this.anomalies.push("unterminated ${"); this.i = src.length; return { kind: "complex-param", text: "", nested: [], quoted }; }
      const content = src.slice(this.i + 2, end);
      this.i = end + 1;
      if (PLAIN_PARAM.test(content)) return { kind: "param", name: content, quoted };
      if (/^[\s|]/.test(content)) this.anomalies.push("a `${ …; }`, whose commands Bash 5.3 runs");
      return { kind: "complex-param", text: content, nested: [...this.nestedIn(content), ...(quoted ? [] : this.processSubs(content))], quoted };
    }
    const name = matchAt(PARAM_AT, src, this.i + 1)?.[0];
    if (name === undefined) return undefined;
    this.i += 1 + name.length;
    return { kind: "param", name, quoted };
  }

  private backquote(quoted: boolean): ShellPart {
    const src = this.src;
    let inner = "";
    this.i += 1;
    while (this.i < src.length && src[this.i] !== "`") {
      const ch = src[this.i]!;
      const next = src[this.i + 1];
      if (ch === "\\" && next !== undefined && ("`$\\".includes(next) || (quoted && next === "\""))) { inner += next; this.i += 2; continue; }
      inner += ch;
      this.i += 1;
    }
    if (this.i >= src.length) this.anomalies.push("unterminated backquote");
    this.i += 1;
    if (this.scans) return { kind: "command-sub", body: [], quoted };
    if (splitsASign(inner)) this.anomalies.push(SPLIT); // `\\⏎` is `\⏎` in there
    return { kind: "command-sub", body: this.sub(inner).list(false), quoted };
  }

  private nestedList(): ShellToken[] {
    if (this.tooDeep()) { this.i = this.src.length; return []; }
    const lexer = new Lexer(this.src, this.depth + 1, this.anomalies, this.closes, this.seen, this.scans);
    lexer.i = this.i;
    const tokens = lexer.list(true);
    this.i = lexer.i;
    for (const [word, span] of [...lexer.spans, ...lexer.innerSpans]) this.innerSpans.set(word, span);
    return tokens;
  }

  private nestedIn(text: string): ShellToken[][] {
    return this.scans ? [] : nestedBodies(this.sub(text).expandingText(undefined));
  }

  /** The `<(…)` and `>(…)` in the word of a `${…}`, which Bash starts there as well. */
  private processSubs(text: string): ShellToken[][] {
    if (this.scans || !/[<>]\(/.test(text)) return [];
    const inner = this.sub(text);
    const bodies: ShellToken[][] = [];
    for (const { index } of text.matchAll(/[<>]\(/g)) {
      if (index < inner.i) continue;
      inner.i = index + 2;
      bodies.push(inner.nestedList());
    }
    return bodies;
  }

  private sub(text: string): Lexer {
    return new Lexer(this.tooDeep() ? "" : text, this.depth + 1, this.anomalies, {}, this.seen);
  }

  /** Whether what comes next is nested deeper than is read: then the line counts as not read ({@link ShellLexResult.unread}). */
  private tooDeep(): boolean {
    if (this.depth < MAX_NESTING) return false;
    this.anomalies.push(TOO_DEEP);
    this.seen.unread = true;
    return true;
  }

  private until(close: string, what: string): string {
    const end = this.src.indexOf(close, this.i);
    if (end < 0) { this.anomalies.push(`unterminated ${what}`); const rest = this.src.slice(this.i); this.i = this.src.length; return rest; }
    const text = this.src.slice(this.i, end);
    this.i = end + close.length;
    return text;
  }

  /**
   * A `$'…'` string, read as Bash reads it: it ends at the first `'` that no backslash pair takes, and a
   * decoded NUL ends its text (`$'-S\0s'` is `-S`), because Bash's strings are C strings.
   */
  private ansiC(): string {
    const src = this.src;
    const start = this.i;
    const simple = this.scans || (this.seen.differs === true && this.seen.simple !== true) ? undefined : simpleAnsiC(src, start);
    if (simple !== undefined && this.seen.simple === true) {
      if (simple.end >= src.length) this.anomalies.push("unterminated $'");
      this.i = simple.end + 1;
      return simple.text;
    }
    while (this.i < src.length && src[this.i] !== "'") this.i += src[this.i] === "\\" ? 2 : 1;
    if (this.i >= src.length) this.anomalies.push("unterminated $'");
    const body = src.slice(start, Math.min(this.i, src.length));
    if (/\\[^abfnrtv\\'"]/.test(body.replace(/\\\\/g, ""))) this.seen.bashQuotes = true;
    const out = decodeAnsiC(body);
    this.i += 1;
    const nul = out.indexOf("\0");
    const text = nul < 0 ? out : out.slice(0, nul);
    if (simple !== undefined && (simple.end + 1 !== this.i || simple.text !== text)) this.seen.differs = true;
    return text;
  }

  /** Index of the `))` that closes an arithmetic body starting at `from`, or -1. */
  private findArithmeticEnd(from: number, quoted = false): number {
    this.closes.of ??= arithmeticCloses(this.src);
    const close = this.closes.of[from - 1]!; // the body starts after its `((`
    if (close < 0 || this.src[close + 1] !== ")") return -1;
    // That counts every parenthesis. One in quotes or in a `$(…)` may not be one of the sum.
    if (!this.scans && this.seen.simple !== true && /['"\\`]|\$[({]/.test(this.src.slice(from, close)) && this.closeOf(")", from, quoted) !== close) this.anomalies.push("a sum with a parenthesis in quotes");
    return close;
  }

  /**
   * Index of the `}`, `]` or `)` that closes a `${`, `$[` or `((` whose contents start at `from`, or -1. In a `"…"` or a
   * here-document some shells read a `'` there as text, though none in the pattern of `${x%'}'}`: when that gives another
   * end, it is an anomaly.
   */
  private closeOf(close: "}" | "]" | ")", from: number, quoted: boolean): number {
    if (this.scans || close === ")") return this.exactEnd(close, from, quoted);
    if (this.seen.simple === true) return this.simpleEnd(close, from);
    const end = this.exactEnd(close, from, quoted);
    if (this.seen.differs !== true && this.simpleEnd(close, from) !== end) this.seen.differs = true;
    return end;
  }

  /** The same by simpler rules: the first `]`, or the `}` that balances the `{`, with what stands in quotes left out. */
  private simpleEnd(close: "}" | "]", from: number): number {
    const src = this.src;
    if (close === "]") return src.indexOf("]", from);
    let depth = 0;
    for (let j = from; j < src.length; j += 1) {
      const ch = src[j]!;
      if (ch === "\\") j += 1;
      else if (ch === "'" || ch === "\"") {
        j = src.indexOf(ch, j + 1);
        if (j < 0) return -1;
      } else if (ch === "{") depth += 1;
      else if (ch === "}" && (depth -= 1) < 0) return j;
    }
    return -1;
  }

  private exactEnd(close: "}" | "]" | ")", from: number, quoted: boolean): number {
    // Nested too deeply to tell: the reading goes on behind the end that the simpler rules give, and the line counts as not read.
    const simple = (): number => this.scans || close === ")" ? -1 : this.simpleEnd(close, from);
    if (this.tooDeep()) return simple();
    let deep = false;
    const find = (quotes: Quotes): number => {
      const found: string[] = [];
      const scanner = new Lexer(this.src, this.depth + 1, found, this.closes, this.seen, true);
      scanner.i = from;
      const at = scanner.endAt(close, quoted, quotes);
      if (found.includes(TOO_DEEP)) { deep = true; this.anomalies.push(TOO_DEEP); }
      return at;
    };
    const end = find(this.seen.plainSh === true ? "plain" : "bash");
    if (deep) return simple();
    if (!quoted || this.scans || end < 0 || !this.src.slice(from, end).includes("'")) return end;
    const others: readonly Quotes[] = close === "}" && TRIMS.test(this.src.slice(from, end)) ? ["plain"] : ["plain", "text"];
    if (others.some((way) => find(way) !== end))
      this.anomalies.push("a `'` in a `${…}` that not every shell reads as a quote");
    return end;
  }

  /** Steps over quotes and expansions to the `close` that ends what is open here. A bare `{` opens nothing, a `[` or `(` does. */
  private endAt(close: "}" | "]" | ")", quoted: boolean, quotes: Quotes): number {
    const src = this.src;
    const open = close === "]" ? "[" : close === ")" ? "(" : undefined;
    for (let inner = 0; this.i < src.length;) {
      const ch = src[this.i]!;
      if (ch === close && inner === 0) return this.i;
      if (ch === "\\") { this.i += 2; continue; }
      if (ch === "'" && quotes !== "text") { this.i += 1; this.until("'", "single quote"); continue; }
      if (ch === "$" && src[this.i + 1] === "'" && quotes === "bash") { this.i += 2; this.ansiC(); continue; }
      if (ch === "\"") { this.i += 1; this.expandingText("\""); continue; }
      if ((ch === "`" || ch === "$") && (ch === "`" ? this.backquote(quoted) : this.dollar(quoted)) !== undefined) continue;
      if (ch === open) inner += 1;
      if (ch === close) inner -= 1;
      this.i += 1;
    }
    return -1;
  }
}

/**
 * For each `(` of `src`, the index of the `)` that balances it, or -1 when none does or a bare newline stands
 * directly inside the pair (arithmetic does not span lines). One pass, so a long run of `(` is not rescanned.
 */
function arithmeticCloses(src: string): Int32Array {
  const closes = new Int32Array(src.length).fill(-1);
  const open: { readonly at: number; broken: boolean }[] = [];
  for (let j = 0; j < src.length; j += 1) {
    const ch = src[j];
    if (ch === "(") open.push({ at: j, broken: false });
    else if (ch === ")") {
      const pair = open.pop();
      if (pair?.broken === false) closes[pair.at] = j;
    } else if (ch === "\n" && src[j - 1] !== "\\" && open.length > 0) open[open.length - 1]!.broken = true;
  }
  return closes;
}

function nestedBodies(parts: readonly ShellPart[]): ShellToken[][] {
  const bodies: ShellToken[][] = [];
  for (const part of parts) {
    if (part.kind === "command-sub" || part.kind === "process-sub") bodies.push([...part.body]);
    else if (part.kind === "complex-param" || part.kind === "arith") bodies.push(...part.nested.map((body) => [...body]));
  }
  return bodies;
}

/** The word's text when it is a single unquoted literal (a reserved-word candidate), else undefined. */
export function plainText(word: ShellWord): string | undefined {
  const only = word.parts.length === 1 ? word.parts[0] : undefined;
  return only?.kind === "text" && !only.quoted ? only.text : undefined;
}

const ANSI_C_SIMPLE: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", "\"": "\"", "?": "?"
};
/** The text of the `$'…'` at `from` and where it ends, with fewer codes known: a `\c` takes any sign after it, also a `'`. */
function simpleAnsiC(src: string, from: number): { readonly text: string; readonly end: number } {
  let text = "";
  let i = from;
  while (i < src.length && src[i] !== "'") {
    if (src[i] !== "\\") { text += src[i]; i += 1; continue; }
    const next = src[i + 1] ?? "";
    const code = ANSI_C_SIMPLE[next] === undefined ? SIMPLE_CODE.exec(src.slice(i + 1, i + 10))?.[0] : undefined;
    if (code === undefined) { text += ANSI_C_SIMPLE[next] ?? `\\${next}`; i += 2; continue; }
    i += 1 + code.length;
    text += code[0] === "c" ? String.fromCharCode(code.charCodeAt(1) & 0x1f)
      : String.fromCodePoint(Math.min(/^[0-7]/.test(code) ? Number.parseInt(code, 8) : Number.parseInt(code.slice(1), 16), 0x10ffff));
  }
  return { text, end: i };
}
const SIMPLE_CODE = /^(?:[0-7]{1,3}|x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|c.)/;
const ANSI_C_CODE = /[0-7]{1,3}|x\{[0-9A-Fa-f]*\}?|x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}/y;
const UTF8 = new TextEncoder();

/**
 * Decode the body of a `$'…'` string as Bash 5 does. Octal and hex escapes are bytes (`\400` and
 * `\x{100}` are NUL), and `\x{…}` takes any number of digits. `\c` masks the next byte: it takes a
 * following `\\` whole, and of a non-ASCII character its first UTF-8 byte, so `\c` before U+0905 is NUL.
 */
function decodeAnsiC(body: string): string {
  let out = "";
  for (let i = 0; i < body.length;) {
    const next = body[i + 1];
    if (body[i] !== "\\" || next === undefined) { out += body[i]; i += 1; continue; }
    const simple = ANSI_C_SIMPLE[next];
    if (simple !== undefined) { out += simple; i += 2; continue; }
    if (next === "c" && i + 2 < body.length) {
      const pair = body.startsWith("\\\\", i + 2);
      const char = pair ? "\\" : String.fromCodePoint(body.codePointAt(i + 2)!);
      const [lead = 0, ...rest] = UTF8.encode(char);
      out += String.fromCharCode(lead === 0x3f ? 0x7f : lead & 0x1f, ...rest);
      i += 2 + (pair ? 2 : char.length);
      continue;
    }
    ANSI_C_CODE.lastIndex = i + 1;
    const code = ANSI_C_CODE.exec(body)?.[0];
    if (code === undefined) { out += `\\${next}`; i += 2; continue; }
    i += 1 + code.length;
    out += String.fromCodePoint(ansiCValue(code));
  }
  return out;
}

function ansiCValue(code: string): number {
  if (/^[0-7]/.test(code)) return Number.parseInt(code, 8) & 0xff;
  const digits = code.slice(1).replace(/[{}]/g, "");
  // Bash keeps the low byte of a hex value, which is its last two digits.
  if (code[0] === "x") return Number.parseInt(digits.slice(-2) || "0", 16);
  return Math.min(Number.parseInt(digits, 16), 0x10ffff);
}
