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
  /** `NAME[…]=value`, or `[…]=value` in the values of an array, where the `[…]` holds blanks, quotes, an expansion or another `[…]`. */
  readonly element?: true;
  /** It starts the command of a `coproc NAME`, such as the `{` of `coproc NAME { …; }`: the word before it is no program. */
  readonly body?: true;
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
  /**
   * The line may hold more than `tokens` show: a part of it has no end or ends where shells do not agree, or it has more than
   * {@link SURE_NESTING} levels.
   */
  readonly unread: boolean;
  /** By the simpler rules of `lexShellLine(line, false, true)` a part of the line ends elsewhere, or holds another text: read it so as well. */
  readonly differs: boolean;
  /** The text of each `$[…]` ({@link isSum}). */
  readonly oldSums: readonly string[];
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
/** A line with more levels than this is read on, up to {@link MAX_NESTING}, but counts as not read. */
const SURE_NESTING = 8;
export const TOO_DEEP = "nesting too deep";
export const OPEN_GROUP = "unterminated group in a file name pattern";
export const NOT_FOLLOWED = "nesting too deep to follow";
/** Words of the shell itself after which a command, or another such word, may stand, with the options of `time`. */
const BEFORE_A_COMMAND: ReadonlySet<string> = new Set(["{", "}", "if", "then", "elif", "else", "fi", "while", "until", "do", "done", "!", "time", "-p", "--"]);
const BEFORE_A_NAME: ReadonlySet<string> = new Set(["for", "select", "function"]);
const ENDS_A_COMMAND = /[ \t]*(?:[;|\n)]|&(?!>)|$)/y;
const ASSIGNS = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;
const COMPOUND: ReadonlySet<string> = new Set(["{", "if", "while", "until", "for", "select", "case", "[["]);
/** How many signs are read again in all by looks for an end that is not there. */
const MAX_LOOKED_AT = 3_000_000;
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
 * `@(a|b)`. The guard reads a line both ways where they differ. "partly": the `$'…'` and the `""` as Bash does and the rest so, for
 * a line that {@link READS_PARTLY} matches: a shell may count the `{` in a `${…}` and read the rest as Bash does. A sum there
 * with a parenthesis in quotes is not certain.
 */
export function lexShellLine(line: string, plainSh = false, simple: boolean | "partly" = false): ShellLexResult {
  const lexer = new Lexer(line, 0, [], {}, { plainSh, simple: simple !== false, partly: simple === "partly", extglob: line.includes("extglob") });
  if (splitsASign(line)) lexer.anomalies.push(SPLIT);
  const tokens = lexer.list(false);
  const { differs, groups, bashQuotes, oldSums = [] } = lexer.seen;
  const unread = simple === "partly" ? lexer.seen.mixes === true : !simple && lexer.seen.unread === true;
  if ((unread || lexer.seen.unread === true) && lexer.anomalies.length === 0) lexer.anomalies.push("a part whose end is not certain");
  return { tokens, anomalies: lexer.anomalies, unread, differs: differs === true || groups === true, groups: groups === true, oldSums, bashQuotes: bashQuotes === true, spans: lexer.spans, innerSpans: lexer.innerSpans };
}

/**
 * Whether `text` can be a sum: values with a sign between each two (`a && b`, `$x * (1 + 2)`). A plain `sh`, which knows no
 * `$[…]`, reads its signs as those of a command line; no shell takes other text (`a; b c`) for a sum.
 */
export function isSum(text: string): boolean {
  const plain = (part: string): boolean => /^[\w\s$+\-*/%<>=!~&|^?:,#]*$/.test(part) && !/[\w$#]\s+[\w$#]/.test(part);
  let sum = true;
  let left = text.replace(/"/g, "");
  for (let round = 0, before = ""; round <= SURE_NESTING * 2 && before !== left; round += 1) {
    before = left;
    left = left.replace(/`[^`]*`|\$\{[^{}]*\}|\$\([^()]*\)|(?:\(|[$\w]\[)([^()[\]{}`]*)[)\]]/g, (_part, inner?: string) => {
      if (inner !== undefined && !plain(inner)) sum = false;
      return "0";
    });
  }
  return sum && plain(left);
}

/** What {@link lexShellLine} reads in another way by its simpler rules than "partly" by them. */
export const READS_PARTLY = /\$['[]|\(\(|""/;
const SPLIT = "a sign that goes on after a `\\` at the end of a line";
/** How a `'` between the braces of a `${…}` is read: as Bash does, without its `$'…'`, or as text, as others do in a `"…"`. */
type Quotes = "bash" | "plain" | "text";
const QUOTE_OR_TEXT = "a `'` in a `${…}` that not every shell reads as a quote";
/** Expansions that end at the same place in every shell. */
const PLAIN_PARTS = /\$\{\w+\}|\$\((?:(?!\bcase\b)(?:[^()[{}'"`\\#<]|(?<!\$)\[)|\((?:(?!\bcase\b)(?:[^()[{}'"`\\#<]|(?<!\$)\[))*\))*\)/g;
const PLAIN_BACKTICKS = /`(?:[^`\\$<(]|\$(?=[\w@*#?!-])|\\(?![`\\$"])|<(?!<)|\((?!\())*`/g;
/** What a quote without an end may have been read wrongly behind. */
const HOLDS_PARTS = /\$[({['"]|`|\(\(|<</;
/** So many `${…}` of a text are looked at once more, with a `'` as text. */
const MAX_TRIES = 32;
/** A `${name}` has no levels. */
const PLAIN_NAME = /(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?=\})/y;
const TRIMS = /^(?:\w+|[@*#?$!-])(?:\[\w+\])?[#%]/;

/** Whether old Bash may end the part of a word that holds `text` in there: it takes the first `}`, and counts parentheses. */
function mayEndIn(text: string): boolean {
  if (/[}\]]/.test(text)) return true;
  if (!text.includes(")")) return false;
  let open = /['"\\`]/.test(text) ? -Infinity : 0;
  for (const ch of text) {
    if (ch === "(") open += 1;
    else if (ch === ")") {
      if (open < 1) return true;
      open -= 1;
    }
  }
  return false;
}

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

const NO_PLAIN_SUM = /['"\\`]|\$[({]/g;

/** Whether `token` ends at `at` and is `NAME=`, so that a `(` there opens the values of an array. */
function endsInAssignment(token: ShellToken | undefined, spans: ReadonlyMap<ShellWord, readonly [number, number]>, at: number): boolean {
  if (token?.kind !== "word" || spans.get(token)?.[1] !== at) return false;
  const last = token.parts.at(-1);
  return last?.kind === "text" && !last.quoted && last.text.endsWith("=") && (token.element === true || /^[^=]*=$/.test(plainText(token) ?? "") && assigns(token));
}

function assigns(word: ShellWord): boolean {
  const first = word.parts[0];
  return word.element === true || (first?.kind === "text" && !first.quoted && ASSIGNS.test(first.text));
}

/** Where the next word of a list stands, as Bash's parser keeps it. */
class Place {
  /** A command may start here, or a word of the shell such as `case`. */
  command = true;
  /** `NAME=value` is an assignment here: where a command starts, after another one, and after a redirect before the command. */
  assignment = true;
  /** In the values of a `NAME=(…)`. */
  inArray = false;
  private parens = 0;
  private name = false; // the next word is the name of a loop or a function
  private coproc = false; // ... or may be the one of a `coproc`
  private named = false; // ... which was the last word, with nothing but blanks around it
  private test = false; // in a `[[ … ]]`
  private arrayEnds = false; // an assignment may follow the array
  private readonly cases: { readonly parens: number; at: "subject" | "in" | "pattern" | "later in a pattern" | "body" }[] = [];

  /** The innermost `case`, when it is this one's own part that comes next and not a `(…)` in it. */
  private get case(): Place["cases"][number] | undefined {
    const last = this.cases.at(-1);
    return last?.parens === this.parens ? last : undefined;
  }

  private set(command: boolean, assignment = command): void {
    this.command = command;
    this.assignment = assignment;
  }

  open(array: boolean): void {
    if (this.case?.at === "pattern") { this.case.at = "later in a pattern"; return; } // `(esac)` is a pattern
    this.parens += 1;
    this.coproc = this.named = false;
    if (this.test || this.inArray) return;
    this.inArray = array;
    this.arrayEnds = this.assignment;
    this.set(!array);
  }

  /** A `)`. True when it closes what was open before the list. */
  close(): boolean {
    const open = this.case;
    if (open?.at === "pattern" || open?.at === "later in a pattern") { open.at = "body"; this.set(true); return false; }
    if (this.parens === 0) return this.cases.length === 0;
    this.parens -= 1;
    while ((this.cases.at(-1)?.parens ?? 0) > this.parens) this.cases.pop();
    if (this.test) return false;
    this.set(!this.inArray, !this.inArray || this.arrayEnds);
    this.inArray = false;
    return false;
  }

  operator(op: string): void {
    if (this.test || this.inArray) return;
    const open = this.case;
    if (open !== undefined && open.at !== "body") return; // a `|` or a newline
    if (open !== undefined && /^;[;&]/.test(op)) { open.at = "pattern"; this.set(false); return; }
    this.name = this.coproc = this.named = false;
    this.set(true);
  }

  redirect(): void {
    this.coproc = this.named = false;
    this.set(false, this.command || this.assignment);
  }

  /** Whether `word`, the next one, starts the command of a `coproc NAME`. */
  startsBody(word: ShellWord): boolean {
    return this.named && COMPOUND.has(plainText(word) ?? "");
  }

  word(word: ShellWord): void {
    const text = plainText(word);
    this.named = false;
    if (this.test) { this.test = text !== "]]"; return; }
    if (this.inArray) return;
    const open = this.case;
    if (open !== undefined && open.at !== "body") {
      if (open.at === "pattern" && text === "esac") { this.cases.pop(); this.set(true); return; }
      open.at = open.at === "subject" ? "in" : open.at !== "in" ? "later in a pattern" : text === "in" ? "pattern" : "in";
      return;
    }
    if (this.name) { this.name = false; this.set(true); return; }
    if (this.command && text !== undefined) {
      if (BEFORE_A_COMMAND.has(text)) { this.coproc = false; return; }
      if (text === "coproc") { this.coproc = true; return; }
      if (text === "esac" && open !== undefined) { this.cases.pop(); return; }
      if (text === "case") this.cases.push({ parens: this.parens, at: "subject" });
      this.name = BEFORE_A_NAME.has(text);
      this.test = text === "[[";
    }
    this.named = this.coproc && !assigns(word) && !COMPOUND.has(text ?? "");
    this.coproc = false;
    this.set(this.named, this.named || (this.assignment && assigns(word)));
  }
}
const IN_A_COMMAND = Object.freeze({ command: false, assignment: false, inArray: false }) as Place;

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
    private readonly closes: { of?: Int32Array; tries?: number; lookedAt?: number; hides?: { readonly from: number; readonly at: number } } = {},
    readonly seen: { bashQuotes?: boolean; unread?: boolean; differs?: boolean; groups?: boolean; oldSums?: string[]; readonly plainSh?: boolean; readonly simple?: boolean; readonly partly?: boolean; mixes?: boolean; readonly extglob?: boolean } = {},
    private readonly scans = false
  ) {}

  /** Whether what is read is the body of a `$(…)` or `<(…)`. */
  private closeParen = false;
  /** A quote before this place surely has no end ({@link noEnd}). */
  private broken = false;
  /** It reads a backtick part of the line itself: that ends at its backtick, whatever quote is open in it. */
  private inBackticks = false;

  /** A token list; with `closeParen`, stops after the `)` that closes a `$(`/`<(`. */
  list(closeParen: boolean): ShellToken[] {
    this.closeParen = closeParen;
    const tokens: ShellToken[] = [];
    let parens = 0;
    let cases = 0;
    const place = new Place();
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if (ch === " " || ch === "\t") { this.i += 1; continue; }
      if (ch === "\\" && src[this.i + 1] === "\n") { this.i += 2; continue; }
      if (ch === "#") { while (this.i < src.length && src[this.i] !== "\n") this.i += 1; continue; }
      if (ch === "\n") { this.i += 1; tokens.push({ kind: "op", op: "\n" }); place.operator("\n"); this.readHeredocBodies(); continue; }
      if (ch === ")") {
        this.i += 1;
        const ends = place.close();
        if (closeParen && ends !== (parens === 0 && cases === 0)) this.seen.differs = true;
        if (closeParen && (this.seen.simple === true ? parens === 0 && cases === 0 : ends)) return tokens;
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
          place.operator(";"); // `for ((…)) do`
          continue;
        }
        place.open(endsInAssignment(tokens.at(-1), this.spans, this.i));
        this.i += 1;
        parens += 1;
        tokens.push({ kind: "op", op: "(" });
        continue;
      }
      const op = /^(?:;;&|;;|;&|;|&&|\|\||\|&|\|)/.exec(src.slice(this.i, this.i + 3))?.[0];
      if (op !== undefined) { this.i += op.length; tokens.push({ kind: "op", op }); place.operator(op); continue; }
      if (ch === "&") {
        const both = this.seen.plainSh === true ? undefined : src.startsWith("&>>", this.i) ? "&>>" : src.startsWith("&>", this.i) ? "&>" : undefined;
        if (both !== undefined) { this.i += both.length; tokens.push(this.redirect(both)); place.redirect(); continue; }
        this.i += 1;
        tokens.push({ kind: "op", op: "&" });
        place.operator("&");
        continue;
      }
      const redirect = matchAt(REDIRECT_AT, src, this.i);
      if (redirect !== null && !(ch === "{" && this.seen.plainSh === true) && !((redirect[1] === "<" || redirect[1] === ">") && src[this.i + redirect[0].length] === "(")) {
        this.i += redirect[0].length;
        tokens.push(this.redirect(redirect[1]!));
        place.redirect();
        continue;
      }
      const start = this.i;
      const previous = tokens[tokens.length - 1];
      let word = this.word(place);
      if (this.seen.plainSh !== true && this.seen.simple !== true && place.startsBody(word)) {
        word = { ...word, body: true };
        this.seen.differs = true;
      }
      place.word(word);
      this.spans.set(word, [start, this.i]);
      // `case … in pat)` inside `$(…)`: that `)` ends a pattern, not the substitution. Counted only at
      // a command position (first token, or after an operator), where `case`/`esac` are keywords.
      if (previous === undefined || previous.kind === "op") {
        const text = plainText(word);
        if (text === "case") cases += 1;
        if (text === "esac" && cases > 0) cases -= 1;
      }
      tokens.push(word);
    }
    if (closeParen) this.notRead("unterminated $( or <(");
    else if (parens > 0 && HOLDS_PARTS.test(src) && !this.broken) this.notRead("unterminated (");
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
      if (this.seen.partly !== true && (exact.delimiter !== simple.delimiter || exact.quoted !== simple.quoted || written.includes("\"\""))) this.seen.differs = true;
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
        const before = joined;
        if (!doc.quoted && this.seen.simple !== true) {
          const whole = joined === undefined ? undefined : joined + raw;
          if (joined !== undefined && (lineText === doc.delimiter || [joined + lineText, whole].includes(doc.delimiter))) {
            this.anomalies.push("a here-document whose end word stands in a line that goes on");
            if (lineText !== doc.delimiter) this.seen.unread = true; // some shells end it here
          }
          joined = /(?:^|[^\\])(?:\\\\)*\\$/.test(raw) ? `${joined ?? ""}${lineText.slice(0, -1)}`.slice(0, doc.delimiter.length + 1) : undefined;
        }
        if (lineText === doc.delimiter) { closed = true; break; }
        // In a `$(…)` Bash also ends it at a line that only begins with the end word, before 5.1 at any such line and since then where a
        // `)` follows: there it is read on behind the word.
        const whole = this.closeParen && this.seen.simple !== true ? [lineText, `${joined ?? before ?? ""}${lineText}`, `${before ?? ""}${raw}`] : [];
        if (whole.some((text) => text.startsWith(doc.delimiter))) {
          this.notRead("a here-document whose end word is not alone on its line");
          if (raw.includes(")")) {
            this.i = end + (lineText.startsWith(doc.delimiter) ? raw.length - lineText.length + doc.delimiter.length : 0);
            this.spans.set(doc.redirect.target, [start, end]);
            return;
          }
        }
        lines.push(lineText);
      }
      if (this.scans && this.closeParen && mayEndIn(lines.join("\n"))) this.notRead("a here-document with a bracket of its own");
      if (this.depth === 0) doc.redirect.heredocSpan = [start, closed ? end : this.src.length];
      if (!closed && lines.length > 0) this.anomalies.push("unterminated here-document");
      this.spans.set(doc.redirect.target, [start, end]);
      const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      doc.redirect.heredoc = doc.quoted || this.scans ? [{ kind: "text", text: body, quoted: true }] : this.sub(body).expandingText(undefined);
    }
  }

  /**
   * One word: adjacent unquoted text, quoted strings and expansions, joined. A group such as `@(a|b)`, which Bash reads with
   * `extglob` on, is part of it, with the blanks and signs in it, and so is the `[…]` of a `NAME[…]=`. `place`: where it stands.
   */
  private word(place = IN_A_COMMAND): ShellWord {
    const parts: ShellPart[] = [];
    let text = "";
    let groups = 0;
    let subscript = -1; // where the `]` of a `NAME[…]` stands
    let element = false;
    let split = false; // whether another reading ends this word in the `[…]`
    const flush = (): void => { if (text.length > 0) { parts.push({ kind: "text", text, quoted: false }); text = ""; } };
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if (ch === "[" && subscript < 0 && parts.length === 0 && this.opensSubscript(text, place)) {
        subscript = this.subscriptEnd(this.i + 1);
        element = subscript >= 0 && !/^\w*$/.test(src.slice(this.i + 1, subscript)) && /^\+?=/.test(src.slice(subscript + 1, subscript + 3));
      }
      if (this.i < subscript && WORD_BREAK.has(ch)) { this.seen.differs = split = true; text += ch; this.i += 1; continue; }
      if ((ch === "<" || ch === ">") && src[this.i + 1] === "(" && (groups > 0 || (parts.length === 0 && text.length === 0))) {
        flush();
        this.i += 2;
        parts.push({ kind: "process-sub", body: this.nestedList() });
        continue;
      }
      if (ch === "(" && (groups > 0 || (this.seen.plainSh !== true && this.seen.simple !== true && /[?*+@!]$/.test(text) && !(place.command && parts.length === 0 && this.opensNoGroup(text))))) { groups += 1; this.seen.groups = true; text += ch; this.i += 1; continue; }
      if (groups > 0 && WORD_BREAK.has(ch)) { if (ch === ")") groups -= 1; text += ch; this.i += 1; continue; }
      if (WORD_BREAK.has(ch)) break;
      if ((ch === "'" || ch === "\"") && src[this.i + 1] === ch) {
        const starts = parts.length === 0 && text.length === 0;
        flush();
        this.i += 2;
        if (ch === "'" || this.seen.simple !== true || this.seen.partly === true) parts.push(EMPTY_QUOTES);
        if (ch === "\"" && starts && this.seen.partly !== true && /[<>\w\\]/.test(src[this.i] ?? "")) this.seen.differs = true;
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
        parts.push(...(inner.length > 0 || (this.seen.simple === true && this.seen.partly !== true) ? inner : [{ kind: "text" as const, text: "", quoted: true }])); // `""` is a word of its own, as `''` is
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
    if (groups > 0) this.notRead(OPEN_GROUP);
    // `a[$i]=1` as a whole command has the same words in every reading, and there it counts as a program whose name is not known.
    if (element && !split && !place.inArray && matchAt(ENDS_A_COMMAND, src, this.i) !== null) element = false;
    if (element) this.seen.differs = true;
    return element ? { kind: "word", parts, element } : { kind: "word", parts };
  }

  /** Whether a `[` after `text` opens the subscript of an assignment, which Bash reads to its `]` before it splits words. */
  private opensSubscript(text: string, place: Place): boolean {
    if (this.seen.plainSh === true || this.seen.simple === true) return false;
    return place.assignment ? /^[A-Za-z_]\w*$/.test(text) : place.inArray && text === "";
  }

  /** Index of the `]` that closes a subscript whose text starts at `from`, or -1. */
  private subscriptEnd(from: number): number {
    return this.lookFor(() => this.exactEnd("]", from, false));
  }

  /** What `find` finds, or -1. A look that finds nothing has read the line to its end: after many of them the line counts as not read. */
  private lookFor(find: () => number): number {
    const lookedAt = this.closes.lookedAt ?? 0;
    if (lookedAt >= MAX_LOOKED_AT) this.seen.unread = true;
    const end = lookedAt >= MAX_LOOKED_AT ? -1 : find();
    if (end < 0) this.closes.lookedAt = lookedAt + this.src.length - this.i;
    return end;
  }

  /** Whether the `(` after `text`, where a command starts, is no part of the word: in `!(…)`, a `!` and a subshell, and in `f+()`, a function. */
  private opensNoGroup(text: string): boolean {
    if (text === "!" && this.seen.extglob === true) this.anomalies.push(NOT_OR_PATTERN);
    return text === "!" || this.src[this.i + 1] === ")";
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
    if (close !== undefined) this.noEnd("unterminated double quote", src);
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
      if (end < 0) { this.notRead("unterminated $["); this.i = src.length; return { kind: "arith", body: "", nested: [], quoted }; }
      const body = src.slice(this.i + 2, end);
      this.i = end + 1;
      if (!this.scans) (this.seen.oldSums ??= []).push(body);
      return { kind: "arith", body, nested: this.nestedIn(body), quoted };
    }
    if (next === "{") {
      const end = this.closeOf("}", this.i + 2, quoted);
      if (end < 0) { this.notRead("unterminated ${"); this.i = src.length; return { kind: "complex-param", text: "", nested: [], quoted }; }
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
    const start = this.i;
    this.i += 1;
    while (this.i < src.length && src[this.i] !== "`") {
      const ch = src[this.i]!;
      const next = src[this.i + 1];
      if (ch === "\\" && next !== undefined && ("`$\\".includes(next) || (quoted && next === "\""))) { inner += next; this.i += 2; continue; }
      inner += ch;
      this.i += 1;
    }
    if (this.i >= src.length) this.noEnd("unterminated backquote", src.slice(0, start));
    this.i += 1;
    if (this.scans) return { kind: "command-sub", body: [], quoted };
    if (splitsASign(inner)) this.anomalies.push(SPLIT); // `\\⏎` is `\⏎` in there
    const unread = this.seen.unread === true;
    const lexer = this.sub(inner);
    lexer.inBackticks = this.depth === 0;
    const body = lexer.list(false);
    if (this.broken) this.seen.unread = unread;
    return { kind: "command-sub", body, quoted };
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

  /** Whether what comes next is nested deeper than is read. Past {@link SURE_NESTING} levels the line counts as not read. */
  private tooDeep(): boolean {
    if (this.depth < SURE_NESTING) return false;
    this.notRead(TOO_DEEP);
    if (this.depth < MAX_NESTING) return false;
    this.anomalies.push(NOT_FOLLOWED);
    return true;
  }

  /** A shell may read what stands here, or behind it, in another way than this lexer ({@link ShellLexResult.unread}). */
  private notRead(what: string): void {
    this.anomalies.push(what);
    this.seen.unread = true;
  }

  /**
   * What surely has no end, as nothing in `before` ends where shells may not agree: no shell runs that, nor what follows. All
   * else without an end counts as not read.
   */
  private noEnd(what: string, before: string): void {
    this.broken ||= (this.depth === 0 || this.inBackticks) && !this.scans && !HOLDS_PARTS.test(before.replace(PLAIN_PARTS, "").replace(PLAIN_BACKTICKS, ""));
    if (this.broken) this.anomalies.push(what);
    else this.notRead(what);
  }

  private until(close: string, what: string): string {
    const end = this.src.indexOf(close, this.i);
    if (end < 0) { this.noEnd(`unterminated ${what}`, this.src.slice(0, this.i)); const rest = this.src.slice(this.i); this.i = this.src.length; return rest; }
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
    const simple = this.scans || this.seen.partly === true || (this.seen.differs === true && this.seen.simple !== true) ? undefined : simpleAnsiC(src, start);
    if (simple !== undefined && this.seen.simple === true) {
      if (simple.end >= src.length) this.notRead("unterminated $'");
      this.i = simple.end + 1;
      return simple.text;
    }
    while (this.i < src.length && src[this.i] !== "'") this.i += src[this.i] === "\\" ? 2 : 1;
    if (this.i >= src.length) this.notRead("unterminated $'");
    const body = src.slice(start, Math.min(this.i, src.length));
    if (/\\[^abfnrtv\\'"]/.test(body.replace(/\\\\/g, ""))) this.seen.bashQuotes = true;
    const out = decodeAnsiC(body);
    this.i += 1;
    const nul = out.indexOf("\0");
    const text = nul < 0 ? out : out.slice(0, nul);
    if (simple !== undefined && (simple.end + 1 !== this.i || simple.text !== text)) this.seen.differs = true;
    return text;
  }

  /** Whether nothing between `from` and `end` hides a parenthesis. The next sign that may is looked up once for all the places before it. */
  private isPlainSum(from: number, end: number): boolean {
    let hides = this.closes.hides;
    if (hides === undefined || from < hides.from || from > hides.at) {
      NO_PLAIN_SUM.lastIndex = from;
      hides = this.closes.hides = { from, at: NO_PLAIN_SUM.exec(this.src)?.index ?? this.src.length };
    }
    return hides.at >= end;
  }

  /** Index of the `))` that closes an arithmetic body starting at `from`, or -1. One in quotes or in a `$(…)` does not. */
  private findArithmeticEnd(from: number, quoted = false): number {
    this.closes.of ??= arithmeticCloses(this.src);
    const close = this.closes.of[from - 1]!; // the body starts after its `((`
    const simple = close >= 0 && this.src[close + 1] === ")" ? close : -1; // this counts every parenthesis
    if ((this.seen.simple === true && this.seen.partly !== true) || this.isPlainSum(from, simple < 0 ? this.src.length : simple)) return simple;
    const noted = this.anomalies.length;
    const exact = this.lookFor(() => this.closeOf(")", from, quoted));
    if (exact >= 0 && exact === simple) return simple;
    const end = exact >= 0 && this.src[exact + 1] === ")" && !/(?:^|[^\\])\n/.test(this.src.slice(from, exact)) ? exact : -1;
    if (this.seen.partly === true) {
      this.seen.mixes ||= simple >= 0 && end !== simple;
      return simple;
    }
    if (exact < 0 && this.anomalies.indexOf(NOT_FOLLOWED, noted) >= 0) return simple; // too deep to tell: read on behind the simpler end, and not read
    if (end !== simple) {
      // Where the simpler count finds no sum, its reading as commands is beside this one, and nothing more is open.
      if (simple >= 0) this.notRead("a sum with a parenthesis in quotes");
      this.seen.differs = true;
    }
    return end;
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
    const name = close === "}" ? matchAt(PLAIN_NAME, this.src, from)?.[0] : undefined;
    if (name !== undefined) return from + name.length;
    if (this.tooDeep()) return simple();
    let deep = false;
    const find = (quotes: Quotes): { readonly at: number; readonly seen: Lexer["seen"] } => {
      const found: string[] = [], seen = { ...this.seen };
      const scanner = new Lexer(this.src, this.depth + 1, found, this.closes, seen, true);
      scanner.i = from;
      const at = scanner.endAt(close, quoted, quotes);
      if (found.includes(NOT_FOLLOWED)) { deep = true; this.notRead(NOT_FOLLOWED); }
      else if (found.includes(TOO_DEEP)) this.notRead(TOO_DEEP);
      if (seen.bashQuotes === true) this.seen.bashQuotes = true;
      return { at, seen };
    };
    let first = find(this.seen.plainSh === true ? "plain" : "bash");
    if (deep) return simple();
    // `"${x:-it's}"`: a `'` that no other one closes is text in there.
    let text = false;
    const tries = this.closes.tries ?? 0;
    if (first.at < 0 && quoted && close === "}" && !TRIMS.test(this.src.slice(from, from + 256)) && tries < MAX_TRIES) {
      this.closes.tries = tries + 1;
      const other = find("text");
      if (other.at >= 0) { first = other; text = true; this.anomalies.push(QUOTE_OR_TEXT); }
    }
    if (first.seen.unread === true) this.seen.unread = true;
    if (first.seen.differs === true) this.seen.differs = true;
    const end = first.at;
    if (text || !quoted || this.scans || end < 0 || !this.src.slice(from, end).includes("'")) return end;
    const others: readonly Quotes[] = close === "}" && TRIMS.test(this.src.slice(from, end)) ? ["plain"] : ["plain", "text"];
    const ends = others.map((way) => find(way).at).filter((at) => at !== end);
    if (ends.length > 0) this.anomalies.push(QUOTE_OR_TEXT);
    // What stands between two ends counts when it can open, close or run something.
    if (ends.some((at) => at < 0 || /[^\w\s'{}.,:=/-]/.test(this.src.slice(Math.min(at, end), Math.max(at, end))))) this.seen.unread = true;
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
