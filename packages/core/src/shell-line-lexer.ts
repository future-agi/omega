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
  /**
   * Where each word of the line itself (not of a substitution) stands in it, and the target of each redirect: for a
   * here-document, where its text stands.
   */
  readonly spans: ReadonlyMap<ShellWord, readonly [start: number, end: number]>;
  /** The same for the words of its `$(…)` and `<(…)`. */
  readonly innerSpans: ReadonlyMap<ShellWord, readonly [start: number, end: number]>;
  /** Whether the `simple` {@link ShellLineEnds} give a part of the line another end than those it was read with. */
  readonly differs: boolean;
  /** Whether a here-document or a `$(…)` of the line has another end when it is read as Bash 3.2 does (`readsEarly` of {@link lexShellLine}). */
  readonly early: boolean;
}

/** Whether the line ended inside a quote or a part that this one of its anomalies names. Shells take a here-document without its end word. */
export const endsOpen = (anomaly: string): boolean => /^unterminated (?!here)/.test(anomaly);

/** The part of a `''` or a `""` that the line writes in just these two characters. It is compared by identity: `$''` or an empty value never is it. */
export const EMPTY_QUOTES: ShellPart = Object.freeze({ kind: "text", text: "", quoted: true });

const MAX_NESTING = 16;
/**
 * Where a `${…}`, a `$[…]` or a sum ends: by `simple` rules (the first `]`, the `}` or the `))` that balances), where
 * `bash` ends them, or as a `plain` sh does, which has no `$[…]`.
 */
export type ShellLineEnds = "simple" | "bash" | "plain";
/** The search for an end only steps over what is nested in it, so it goes deeper. */
const MAX_SEARCH = 200;
/** So many signs are stepped over in the searches of one line. A longer one counts as not read. */
const MAX_STEPS = 2_000_000;
/** What may stand in the next line of a `[[ … ]]`, after empty lines and comments. */
const GOES_ON = /^(?:\s*#[^\n]*(?:\n|$))*\s*(?:&&|\|\||\)|\]\]|$)/;
/** So many lists of arrays that Bash cannot read are left out in one line. */
const MAX_BROKEN_LISTS = 4;
/** Words that a command may follow, so that a `case` behind one is a keyword; the simple rules see it only behind an operator. */
const BEFORE_A_COMMAND = new Set(["{", "!", "if", "then", "elif", "else", "while", "until", "do", "time"]);
/** So many words of a line are read in both ways; a line that goes beyond is refused ({@link TOO_MANY_WAYS}). */
const MAX_AGAIN = 10_000;
/** Commands that are given names of variables. */
const GIVEN_NAMES = new Set(["for", "select", "read", "export", "declare", "typeset", "local", "readonly", "mapfile", "readarray", "printf", "getopts", "unset", "let"]);
const MORE_THAN_ONE_WAY = "an assignment that shells read in more than one way";
export const TOO_MANY_WAYS = "too many assignments that shells read in more than one way";
const PLAIN_PARAM = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!\-])$/;
const REDIRECT_AT = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?(<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)/;
const WORD_BREAK = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

/**
 * Lex a bash command line. Pure; never throws. `readsEarly`: a here-document in a `$(…)` also ends at the first `)` that closes
 * no other, even with its end word alone on a line further on, as Bash 3.2 does; the `$(…)` itself ends there in a `${…}` too.
 */
export function lexShellLine(line: string, by: ShellLineEnds = "simple", readsEarly = false): ShellLexResult {
  const ways = new Set<HereEnd>();
  const lexer = new Lexer(line, 0, [], {}, by).endingHere(ways, readsEarly);
  const tokens = lexer.list(false);
  const others: ShellToken[][] = [];
  let { differs } = lexer.work;
  const behind = [...lexer.work.behind];
  for (const way of ways) {
    const other = new Lexer(line, 0, lexer.anomalies, {}, by).endingHere(ways, readsEarly, way);
    others.push(other.list(false));
    differs ||= other.work.differs;
    behind.push(...other.work.behind);
  }
  for (let n = 0; n < behind.length; n += 1) {
    if (behind.indexOf(behind[n]!) < n) continue;
    if (n >= MAX_BROKEN_LISTS) { lexer.anomalies.push("nesting too deep"); break; }
    const next = new Lexer(behind[n]!, 0, [], {}, by).endingHere(new Set(), readsEarly);
    others.push(next.list(false));
    behind.push(...next.work.behind);
    differs = true;
  }
  return { tokens: withOthers(tokens, others), anomalies: [...new Set(lexer.anomalies)], spans: lexer.spans, innerSpans: lexer.innerSpans, differs, early: lexer.work.early };
}

/** The other readings of the line ({@link HereEnd}) stand before it, as the commands of a `(( ))`: each is judged, and none changes what follows. */
function withOthers(tokens: ShellToken[], others: readonly ShellToken[][]): ShellToken[] {
  return others.length === 0 ? tokens : [{ kind: "arith-command", body: "", nested: others }, { kind: "op", op: ";" }, ...tokens];
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
  readonly redirect: { readonly target: ShellWord; heredoc?: readonly ShellPart[]; heredocSpan?: readonly [number, number] };
}

/** The name a word is or begins with, as `a` and `a=b` do, and whether the word gives it a value. */
function leadingName(word: ShellWord): readonly [name: string, sets: boolean] {
  const first = word.parts[0];
  const match = first?.kind === "text" && !first.quoted ? /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+?=)?/.exec(first.text) : null;
  return match === null ? ["", false] : [match[1]!, match[3] !== undefined];
}

/**
 * Where a here-document in a `$(…)` or a `<(…)` ends when no line is its end word alone, or before such a line: at a line
 * that begins with the end word and has a `)` behind it (`begins`, as Bash 5.2 reads it), at a line that is the end word and
 * a `)` (`word`, as Bash 5.1 does) or that begins with the end word (`line`, as Bash 4 does), or at the `)` that closes the
 * substitution (`close`; `remarks`: one behind a `#` does not count), as older ones do.
 */
type HereEnd = "begins" | "word" | "line" | "close" | "remarks";
/** So many signs are read for these ends in one line. In a longer one the texts that follow are read as commands. */
const MAX_END_SEARCH = 300_000;
/** The same for an end that only Bash 3.2 sees, before the end word. */
const MAX_EARLY_SEARCH = 20_000_000;

/** How the here-document whose text starts at `from` of `text` ends in each of these ways: where it ends, and where the line goes on. `read`: how many signs that took, when no line is its end word; `looked`: how many it took behind such a line; `closed`: where that stands, or -1. */
function otherEnds(
  text: string,
  from: number,
  doc: { readonly delimiter: string; readonly stripTabs: boolean },
): { readonly ends: ReadonlyMap<HereEnd, readonly [end: number, next: number]>; readonly read: number; readonly looked: number; readonly closed: number } {
  const ends = new Map<HereEnd, readonly [number, number]>();
  let closed = -1;
  let read = 0;
  // A line that ends with `\` goes on in the next one: `begun` is where the first of them starts, `joined` what they hold.
  let begun = -1;
  let joined = "";
  for (let at = from; at < text.length;) {
    const newline = text.indexOf("\n", at);
    const stop = newline < 0 ? text.length : newline;
    const tabs = doc.stripTabs ? /^\t*/.exec(text.slice(at, stop))![0].length : 0;
    const line = text.slice(at + tabs, stop);
    read = stop - from;
    if (line === doc.delimiter) { closed = at; break; }
    const tries: (readonly [start: number, line: string, before: number])[] = line.startsWith(doc.delimiter) ? [[at, line, 0]] : [];
    if (begun >= 0) tries.push([begun, joined + text.slice(at, stop), joined.length]);
    for (const [start, whole, before] of tries) {
      const behind = doc.delimiter.length;
      if (!whole.startsWith(doc.delimiter)) continue;
      const next = before === 0 ? at + tabs + behind : at + Math.max(0, behind - before);
      if (!ends.has("line")) ends.set("line", [start, whole[behind] === ")" ? next : Math.min(stop + 1, text.length)]);
      if (!whole.includes(")", behind)) continue;
      if (!ends.has("begins")) ends.set("begins", [start, next]);
      if (whole[behind] === ")" && !ends.has("word")) ends.set("word", [start, next]);
    }
    if (line.endsWith("\\") && /(?:^|[^\\])(?:\\\\)*\\$/.test(line)) {
      joined = `${begun < 0 ? "" : joined}${line.slice(0, -1)}`.slice(0, doc.delimiter.length + 1);
      if (begun < 0) begun = at;
    } else begun = -1;
    at = stop + 1;
  }
  let looked = 0;
  for (const way of ["close", "remarks"] as const) {
    const close = closingParen(text, from, way === "remarks");
    if (closed >= 0) looked += (close < 0 ? text.length : close) - from;
    if (close >= 0) ends.set(way, [close, close]);
  }
  return { ends, read: closed < 0 ? read : 0, looked, closed };
}

/**
 * The first `)` from `from` on that closes no `(` of `text`, or -1; what stands in quotes is left out, and with `remarks` what
 * stands behind a `#`. `before`: only one before the sign that ends a part in which `opens` opens another.
 */
function closingParen(text: string, from: number, remarks: boolean, before?: string, opens?: string): number {
  let open = 0;
  let inner = 0;
  for (let at = from; at < text.length; at += 1) {
    const ch = text[at]!;
    if (ch === "\\") at += 1;
    else if (ch === "'" || ch === "\"" || ch === "`") {
      const escapes = ch !== "'" || text[at - 1] === "$";
      for (at += 1; at < text.length && text[at] !== ch; at += 1) if (escapes && text[at] === "\\") at += 1;
    } else if (remarks && ch === "#" && (at === from || " \t\n".includes(text[at - 1]!))) {
      const end = text.indexOf("\n", at);
      at = end < 0 ? text.length : end;
    } else if (ch === "(") open += 1;
    else if (ch === ")" && (open -= 1) < 0) return at;
    else if (opens !== undefined && text.startsWith(opens, at)) inner += 1;
    else if (ch === before && (inner -= 1) < 0) return -1;
  }
  return -1;
}

class Lexer {
  private i = 0;
  /** How many words are read, and how many of these once more ({@link bothWays}); one count for the whole line. */
  work: { read: number; again: number; readonly way?: HereEnd; readonly ways?: Set<HereEnd>; searched?: number; steps: number; sums: number; differs: boolean; behind: string[]; early: boolean; readonly readsEarly?: boolean; looked?: number } = { read: 0, again: 0, steps: 0, sums: 0, differs: false, behind: [], early: false };
  /** The names in the line, each with the word that has it first. */
  private names = new Map<string, ShellWord>();
  private pending: PendingHeredoc[] = [];
  readonly spans = new Map<ShellWord, readonly [number, number]>();
  readonly innerSpans = new Map<ShellWord, readonly [number, number]>();
  /** Whether a `)` ends what this lexer reads. */
  private inParens = false;

  /**
   * `anomalies` is shared with every nested lexer, so one list reports the whole line; `closes`
   * ({@link arithmeticCloses}, filled on first use, and what {@link endOf} found) with those that read the same text.
   * `searches`: it only looks for an end, so what is nested is stepped over and not read.
   */
  constructor(
    private readonly src: string,
    private readonly depth: number,
    readonly anomalies: string[],
    private readonly closes: { of?: Int32Array; found?: Map<string, number> } = {},
    private readonly ends: ShellLineEnds = "simple",
    private readonly searches = false
  ) {}

  /** This lexer, and all it starts, with these ways for a here-document to end; `readsEarly`: also before its end word. */
  endingHere(ways: Set<HereEnd>, readsEarly: boolean, way?: HereEnd): this {
    this.work = { read: 0, again: 0, steps: 0, sums: 0, differs: false, behind: [], early: false, readsEarly, ways, searched: 0, ...(way === undefined ? {} : { way }) };
    return this;
  }

  /** A token list; with `closeParen`, stops after the `)` that closes a `$(`/`<(`. */
  list(closeParen: boolean): ShellToken[] {
    const tokens: ShellToken[] = [];
    this.inParens = closeParen;
    let parens = 0;
    let cases = 0;
    let behind = -1; // where a word may go on with an assignment
    const joined = new Set<ShellToken>(); // the words that may belong to what stands before them
    const near = new Set<ShellToken>(); // all words that start there
    let from = 0; // where this command starts
    let evaluated = -1; // where an `eval` stands
    let naming = -1; // where a command stands that is given names
    let again: { readonly words: ShellToken[]; readonly read: number } | undefined; // the part of this command that is read again
    let level = 0; // in how many brackets this command stands
    let array = -1; // how many brackets are open in the list of an array
    let noSum = -1; // how many brackets are open around a `((` that is no sum: Bash reads what it holds once more ({@link textOf})
    const inArray = (): void => {
      // Bash cannot read a sign of the shell there, and goes on in the next line.
      const next = array < 0 || this.searches ? -1 : src.indexOf("\n", this.i);
      if (next >= 0) this.work.behind.push(src.slice(next + 1));
      array = -1;
    };
    let test = -1; // the token of an open `[[`
    const endTest = (sure: boolean): void => {
      // A plain `sh` has no `[[`: it is a word there, and what follows a `;` in it a command.
      if (test < 0 || !(sure || this.work.differs)) return;
      const word: ShellWord = { kind: "word", parts: [{ kind: "text", text: "[[", quoted: true }] };
      this.spans.set(word, this.spans.get(tokens[test] as ShellWord)!);
      tokens[test] = word;
      test = -1;
      this.work.differs = true;
    };
    const nextCommand = (ends = false): void => {
      if (parens > level && !ends) return; // in the list of an array
      from = this.i;
      if (again === undefined) return;
      const size = this.work.read - again.read;
      if (this.work.again + size > MAX_AGAIN) {
        this.anomalies.push(TOO_MANY_WAYS);
        for (const word of again.words) joined.delete(word);
      } else {
        this.work.again += size;
        this.work.read += size;
      }
      again = undefined;
    };
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if (ch === " " || ch === "\t") { this.i += 1; continue; }
      if (ch === "\\" && src[this.i + 1] === "\n") { if (behind === this.i) behind += 2; this.i += 2; continue; }
      if (ch === "#") {
        const start = this.i;
        while (this.i < src.length && src[this.i] !== "\n") this.i += 1;
        if (start === behind && src[this.i - 1] === "\\") behind = this.i + 1; // the line may go on
        continue;
      }
      if (ch === "\n") { this.i += 1; endTest(tokens[tokens.length - 1]?.kind === "word" && !GOES_ON.test(src.slice(this.i, this.i + 256))); tokens.push({ kind: "op", op: "\n" }); this.readHeredocBodies(closeParen); nextCommand(); continue; }
      if (ch === ")") {
        this.i += 1;
        if (parens === array) array = -1;
        if (closeParen && parens === 0 && cases === 0) return nextCommand(true), this.bothWays(tokens, joined, near);
        if (parens > 0) parens -= 1;
        if (parens === noSum) {
          noSum = -1;
          this.work.sums -= 1;
        }
        if (parens < level) {
          level = parens;
          nextCommand();
        }
        behind = this.i;
        tokens.push({ kind: "op", op: ")" });
        continue;
      }
      if (ch === "(") {
        const before = tokens[tokens.length - 1];
        const ofArray = this.ends === "bash" && src[this.i - 1] === "=" && before?.kind === "word" && leadingName(before)[1];
        if (array >= 0) inArray();
        const arith = src[this.i + 1] === "(" && !ofArray ? this.findArithmeticEnd(this.i + 2) : -1;
        const brackets = arith >= 0 && this.twoBrackets(this.i + 2, arith, before?.kind === "word" && plainText(before) === "for");
        if (brackets && this.ends === "bash" && !this.searches) this.work.behind.push(src.slice(arith + 2)); // most often it is a sum, and Bash goes on behind it
        if (arith >= 0 && !brackets) {
          const body = src.slice(this.i + 2, arith);
          this.i = arith + 2;
          behind = this.i;
          tokens.push({ kind: "arith-command", body, nested: this.nestedInSum(body) });
          continue;
        }
        if (this.ends === "bash" && src[this.i + 1] === "(" && arith < 0 && !ofArray && noSum < 0) {
          noSum = parens;
          this.work.sums += 1;
        }
        this.i += 1;
        parens += 1;
        if (ofArray && array < 0) array = parens;
        const last = tokens[tokens.length - 1];
        if (last === undefined || last.kind === "op") {
          level = parens; // a list of commands
          nextCommand();
        }
        tokens.push({ kind: "op", op: "(" });
        continue;
      }
      const op = /^(?:;;&|;;|;&|;|&&|\|\||\|&|\|)/.exec(src.slice(this.i, this.i + 3))?.[0];
      if (op !== undefined) { this.i += op.length; if (op[0] === ";") endTest(true); inArray(); nextCommand(); tokens.push({ kind: "op", op }); continue; }
      if (ch === "&") {
        const both = src.startsWith("&>>", this.i) ? "&>>" : src.startsWith("&>", this.i) ? "&>" : undefined;
        if (both !== undefined) { this.i += both.length; tokens.push(this.redirect(both)); continue; }
        this.i += 1;
        endTest(true);
        inArray();
        nextCommand();
        tokens.push({ kind: "op", op: "&" });
        continue;
      }
      const redirect = REDIRECT_AT.exec(src.slice(this.i, this.i + 40));
      if (redirect !== null && !((redirect[1] === "<" || redirect[1] === ">") && src[this.i + redirect[0].length] === "(")) {
        this.i += redirect[0].length;
        inArray();
        tokens.push(this.redirect(redirect[1]!));
        continue;
      }
      const start = this.i;
      const word = this.word();
      if (start === behind) near.add(word);
      if ((start === behind || (evaluated >= from && behind > evaluated)) && this.mayBelong(word, start)) {
        joined.add(word);
        again ??= { words: [], read: this.work.read };
        again.words.push(word);
      }
      this.work.read += 1;
      const plain = plainText(word) ?? "";
      if (plain === "eval") evaluated = start;
      if (plain === "]]") test = -1;
      const [name, sets] = leadingName(word);
      if (name.length > 0 && (sets || naming >= from) && !this.names.has(name)) this.names.set(name, word);
      if (GIVEN_NAMES.has(plain)) naming = start;
      this.spans.set(word, [start, this.i]);
      // `case … in pat)` inside `$(…)`: that `)` ends a pattern, not the substitution. Counted only at
      // a command position (first token, or after an operator), where `case`/`esac` are keywords.
      const previous = tokens[tokens.length - 1];
      const behindKeyword = this.ends !== "simple" && previous?.kind === "word" && BEFORE_A_COMMAND.has(plainText(previous) ?? "");
      if (previous === undefined || previous.kind === "op" || behindKeyword) {
        const text = plainText(word);
        if (text === "case") { cases += 1; this.work.differs ||= behindKeyword; }
        if (text === "[[" && this.ends === "plain") test = tokens.length;
        if (text === "esac" && cases > 0) cases -= 1;
      }
      tokens.push(word);
    }
    if (closeParen) this.anomalies.push("unterminated $( or <(");
    if (noSum >= 0) this.work.sums -= 1;
    if (this.pending.length > 0) this.pending = [];
    nextCommand(true);
    return this.bothWays(tokens, joined, near);
  }

  /**
   * Whether the sum with its contents at `from` is commands in brackets, as one with a here-document in it is. A plain `sh` has no
   * `((…))`: there, no sum begins with two words side by side, and only the one of a `for` holds a `;`. `sum`: it is a `$((`.
   */
  private twoBrackets(from: number, end: number, ofFor: boolean, sum = false): boolean {
    if (this.ends === "simple") return false;
    const src = this.src;
    const plain = this.ends === "plain" && !sum && !ofFor;
    let found = plain && /^\s*[\w./-]+[ \t]+(?:[\w"'`]|\$[{(])/.test(src.slice(from, end));
    let doc = false;
    const inside = new Lexer(src, this.depth, [], this.closes, this.ends, true);
    inside.work = { ...this.work };
    let at = from;
    for (; at < end && !found; at += 1) {
      const ch = src[at]!;
      inside.i = at;
      if (ch === "'" || ch === "\"") at = Math.max(at, src.indexOf(ch, at + 1));
      else if ((ch === "`" || ch === "$") && (ch === "`" ? inside.backquote(false) : inside.dollar(false)) !== undefined) at = inside.i - 1; // what is nested is the same in both
      else if (ch === "<" && src[at + 1] === "<") doc = true;
      else found = ch === "\n" ? doc || plain : ch === ";" && plain;
    }
    this.work.steps = inside.work.steps + at - from;
    if (!found) return false;
    this.work.differs = true;
    if (this.work.steps > MAX_STEPS) this.anomalies.push("nesting too deep");
    return this.work.steps <= MAX_STEPS;
  }

  /** Whether `word` may belong to the assignment before it: shells do not agree on that. */
  private mayBelong(word: ShellWord, start: number): boolean {
    const written = this.src.slice(start, this.i);
    const empty = (part: ShellPart): boolean => part.kind === "text" && part.quoted && part.text === "";
    if (!written.includes("\"") || !word.parts.some(empty)) return false;
    if (!word.parts.every(empty)) this.anomalies.push(MORE_THAN_ONE_WAY);
    return true;
  }

  /** The commands of `tokens` that have a word of `joined`, read in both ways: as they are, and as the command that then follows. */
  private bothWays(tokens: ShellToken[], joined: ReadonlySet<ShellToken>, near: ReadonlySet<ShellToken>): ShellToken[] {
    if (joined.size === 0) return tokens;
    const out: ShellToken[] = [];
    let rest: ShellToken[] | undefined;
    let open = 0;
    const end = (): void => {
      // `||`: what stood before may hold as well. The assignment: Bash reads no keyword behind one.
      if (rest !== undefined && rest.length > 0) {
        const certain = this.setsNewNames(rest);
        if (certain) this.anomalies.push(MORE_THAN_ONE_WAY);
        for (const token of [{ kind: "op", op: certain ? ";" : "||" } as const, this.emptyAssignment(), ...rest]) out.push(token);
      }
      rest = undefined;
    };
    for (const token of tokens) {
      if (rest !== undefined && token.kind === "op") {
        if (token.op === "(") open += 1;
        else if (token.op === ")" && open > 0) open -= 1;
        else if (open === 0) end();
      }
      out.push(token);
      if (joined.has(token)) {
        if (rest === undefined) open = 0;
        rest ??= [];
      } else if (!near.has(token)) rest?.push(token);
    }
    end();
    return out;
  }

  /** Whether `command` only gives values to names that the line did not have before it. */
  private setsNewNames(command: readonly ShellToken[]): boolean {
    const own = new Set(command);
    let open = 0;
    return command.every((token) => {
      if (token.kind === "op") open += token.op === "(" ? 1 : token.op === ")" ? -1 : 0;
      if (token.kind !== "word" || open > 0) return token.kind !== "arith-command";
      const [name, sets] = leadingName(token);
      return sets && own.has(this.names.get(name)!);
    });
  }

  /** `lexer`, which reads a part of this text, knows what stands around it. */
  private inside(lexer: Lexer): Lexer {
    lexer.work = this.work;
    lexer.names = this.names;
    return lexer;
  }

  private emptyAssignment(): ShellWord {
    const word: ShellWord = { kind: "word", parts: [{ kind: "text", text: "_=", quoted: false }] };
    this.spans.set(word, [this.i, this.i]);
    return word;
  }

  private redirect(op: string): ShellRedirect {
    while (this.src[this.i] === " " || this.src[this.i] === "\t") this.i += 1;
    if (this.i >= this.src.length || WORD_BREAK.has(this.src[this.i]!)) {
      this.anomalies.push(`redirect ${op} has no target`);
      return { kind: "redirect", op };
    }
    const start = this.i;
    const target = this.word();
    this.spans.set(target, [start, this.i]);
    const result: { kind: "redirect"; op: string; target: ShellWord; heredoc?: readonly ShellPart[]; heredocSpan?: readonly [number, number] } = { kind: "redirect", op, target };
    if (op === "<<" || op === "<<-") {
      // A shell expands nothing in an end word: `$E` ends at a line `$E`.
      const written = this.ends !== "simple" && target.parts.some((part) => part.kind !== "text") ? this.src.slice(start, this.i) : undefined;
      if (written !== undefined) this.work.differs = true;
      this.pending.push({
        delimiter: written?.replace(/\\([\s\S])|["']/g, "$1") ?? target.parts.map((part) => (part.kind === "text" ? part.text : "")).join(""),
        stripTabs: op === "<<-",
        quoted: written === undefined ? target.parts.some((part) => part.kind !== "text" || part.quoted) : /["'\\]/.test(written),
        redirect: result
      });
      result.heredoc = [];
    }
    return result;
  }

  /** Where `doc` ends in the way the line is read now. The other ways it has are noted, so that the line is read in each of them ({@link lexShellLine}). */
  private otherEnd(doc: PendingHeredoc): readonly [end: number, next: number] | undefined {
    const reading = this.work;
    if (reading.searched === undefined) return undefined;
    if (reading.searched > MAX_END_SEARCH || (reading.looked ?? 0) > MAX_EARLY_SEARCH) {
      this.anomalies.push(TOO_MANY_WAYS);
      return [this.i, this.i];
    }
    const { ends, read, looked, closed } = otherEnds(this.src, this.i, doc);
    reading.searched += read;
    reading.looked = (reading.looked ?? 0) + looked;
    const places = new Set<number>(); // where the line goes on in the ways that are noted
    const usual = closed < 0 ? -1 : this.src.indexOf(")", closed);
    const early = (way: HereEnd): boolean => closed >= 0 && (way === "close" || way === "remarks");
    for (const [way, [, next]] of ends) {
      if (places.has(next) || (early(way) && next === usual)) continue;
      places.add(next);
      if (early(way) && reading.readsEarly !== true) reading.early = true;
      else reading.ways!.add(way);
    }
    return reading.way === undefined || (early(reading.way) && reading.readsEarly !== true) ? undefined : ends.get(reading.way);
  }

  /**
   * What the text of `doc` holds. Bash reads a `((…))` that turns out to be no sum once more, and then the lines of a
   * here-document in it are commands.
   */
  private textOf(doc: PendingHeredoc, text: string): ShellPart[] {
    const parts: ShellPart[] = doc.quoted || this.searches ? [{ kind: "text", text, quoted: true }] : this.sub(text).expandingText(undefined);
    if (this.ends !== "bash" || this.searches || this.work.sums === 0) return parts;
    this.work.differs = true;
    return [...parts, { kind: "command-sub", body: this.sub(text).list(false), quoted: true }];
  }

  /** `inParens`: the list stands in a `$(…)` or a `<(…)`. */
  private readHeredocBodies(inParens: boolean): void {
    const pending = this.pending;
    this.pending = [];
    for (const doc of pending) {
      const other = inParens ? this.otherEnd(doc) : undefined;
      if (other !== undefined) {
        const text = this.src.slice(this.i, other[0]);
        this.i = other[1];
        doc.redirect.heredoc = this.textOf(doc, text);
        if (this.src[this.i - 1] !== "\n") return; // the line goes on, and has no text for the here-documents behind this one
        continue;
      }
      const lines: string[] = [];
      const start = this.i;
      let end = start;
      let closed = false;
      let begun = ""; // the lines before this one that end with `\`: shells read them as one with it
      while (this.i < this.src.length) {
        const newline = this.src.indexOf("\n", this.i);
        const raw = this.src.slice(this.i, newline < 0 ? this.src.length : newline);
        end = this.i;
        this.i = newline < 0 ? this.src.length : newline + 1;
        const lineText = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
        const whole = begun === "" ? lineText : begun + raw;
        if ((whole === doc.delimiter) !== (lineText === doc.delimiter)) this.work.differs = true;
        if (whole === doc.delimiter) { closed = true; break; }
        const goesOn = this.ends !== "simple" && !doc.quoted && lineText.endsWith("\\") && /(?:^|[^\\])(?:\\\\)*\\$/.test(lineText);
        begun = goesOn ? whole.slice(0, -1).slice(0, doc.delimiter.length + 1) : "";
        lines.push(lineText);
      }
      if (this.depth === 0) doc.redirect.heredocSpan = [start, closed ? end : this.src.length];
      if (!closed && lines.length > 0) this.anomalies.push("unterminated here-document");
      this.spans.set(doc.redirect.target, [start, end]);
      const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      doc.redirect.heredoc = this.textOf(doc, body);
    }
  }

  /** One word: adjacent unquoted text, quoted strings and expansions, joined. */
  private word(): ShellWord {
    const parts: ShellPart[] = [];
    let text = "";
    const flush = (): void => { if (text.length > 0) { parts.push({ kind: "text", text, quoted: false }); text = ""; } };
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if ((ch === "<" || ch === ">") && src[this.i + 1] === "(" && parts.length === 0 && text.length === 0) {
        this.i += 2;
        parts.push({ kind: "process-sub", body: this.nestedList() });
        continue;
      }
      if (WORD_BREAK.has(ch)) break;
      if ((ch === "'" || ch === "\"") && src[this.i + 1] === ch) { flush(); this.i += 2; parts.push(EMPTY_QUOTES); continue; }
      if (ch === "\\") {
        const next = src[this.i + 1];
        if (next === "\n") { this.i += 2; continue; }
        flush();
        parts.push({ kind: "text", text: next ?? "\\", quoted: true });
        this.i += next === undefined ? 1 : 2;
        continue;
      }
      if (ch === "'") { flush(); this.i += 1; parts.push({ kind: "text", text: this.until("'", "single quote"), quoted: true }); continue; }
      if (ch === "$" && src[this.i + 1] === "'") { flush(); this.i += 2; parts.push({ kind: "text", text: this.ansiC(), quoted: true }); continue; }
      if (ch === "\"" || (ch === "$" && src[this.i + 1] === "\"")) {
        flush();
        this.i += ch === "$" ? 2 : 1;
        const inner = this.expandingText("\"");
        parts.push(...(inner.length > 0 ? inner : [{ kind: "text" as const, text: "", quoted: true }])); // `""` is a word of its own, as `''` is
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
    return { kind: "word", parts };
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
      const end = this.findArithmeticEnd(this.i + 3, true);
      if (end >= 0 && !this.twoBrackets(this.i + 3, end, false, true)) {
        const body = src.slice(this.i + 3, end);
        this.i = end + 2;
        return { kind: "arith", body, nested: this.nestedInSum(body, this.ends === "bash"), quoted };
      }
    }
    if (next === "(") { this.i += 2; return { kind: "command-sub", body: this.nestedList(), quoted }; }
    if (next === "[" && this.ends === "plain") {
      const end = this.searches || this.work.differs ? this.i : this.endOf("]", this.i + 2);
      if (end < 0 || /[;'"`\n]/.test(src.slice(this.i + 2, end))) this.work.differs = true;
      return undefined;
    }
    if (next === "[") {
      if (!quoted && this.cut("]")) return { kind: "arith", body: "", nested: [], quoted };
      const end = this.endOf("]", this.i + 2);
      if (end < 0) { this.anomalies.push("unterminated $["); this.work.differs = true; this.i = src.length; return { kind: "arith", body: "", nested: [], quoted }; }
      const body = src.slice(this.i + 2, end);
      this.i = end + 1;
      return { kind: "arith", body, nested: this.nestedIn(body), quoted };
    }
    if (next === "{") {
      if (!quoted && this.cut("}")) return { kind: "complex-param", text: "", nested: [], quoted };
      const end = this.endOf("}", this.i + 2, quoted);
      if (end < 0) { this.anomalies.push("unterminated ${"); this.work.differs = true; this.i = src.length; return { kind: "complex-param", text: "", nested: [], quoted }; }
      const content = src.slice(this.i + 2, end);
      this.i = end + 1;
      if (PLAIN_PARAM.test(content)) return { kind: "param", name: content, quoted };
      return { kind: "complex-param", text: content, nested: quoted || this.ends === "simple" ? this.nestedIn(content) : this.nestedInUnquoted(content), quoted };
    }
    const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!\-])/.exec(src.slice(this.i + 1, this.i + 256))?.[0];
    if (name === undefined) return undefined;
    this.i += 1 + name.length;
    return { kind: "param", name, quoted };
  }

  /**
   * Whether the `${…}` or `$[…]` that starts here is left at a `)` in it, for that ends what stands around it: a sum in every
   * Bash, a `$(…)` in Bash 3.2. Read so only with `readsEarly`; without, it is noted that the line has such a place.
   */
  private cut(close: "]" | "}"): boolean {
    const opens = this.ends === "simple" ? (close === "}" ? "{" : undefined) : close === "}" ? "${" : "[";
    const at = this.inParens ? closingParen(this.src, this.i + 2, false, close, opens) : -1;
    if (at < 0) return false;
    this.work.early = true;
    if (this.work.readsEarly !== true) return false;
    this.i = at;
    return true;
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
    return { kind: "command-sub", body: this.searches ? [] : this.sub(inner).list(false), quoted };
  }

  private nestedList(): ShellToken[] {
    const from = this.i;
    if (this.depth >= (this.searches ? MAX_SEARCH : MAX_NESTING) || (this.searches && this.work.steps > MAX_STEPS)) { this.anomalies.push("nesting too deep"); this.i = this.src.length; return []; }
    const lexer = this.inside(new Lexer(this.src, this.depth + 1, this.anomalies, this.closes, this.ends, this.searches));
    lexer.i = this.i;
    const tokens = lexer.list(true);
    this.i = lexer.i;
    if (this.searches) this.work.steps += this.i - from;
    for (const [word, span] of [...lexer.spans, ...lexer.innerSpans]) this.innerSpans.set(word, span);
    return tokens;
  }

  private nestedIn(text: string): ShellToken[][] {
    return this.searches ? [] : nestedBodies(this.sub(text).expandingText(undefined));
  }

  /** What stands in a `${…}` without quotes around it, or in a sum: a quote in it hides what it holds. In Bash a `<(…)` counts in a `${…}`. */
  private nestedInUnquoted(text: string, processes = this.ends === "bash"): ShellToken[][] {
    if (this.searches) return [];
    if (/['"][^]*[$`]/.test(text) || (processes && /[<>]\(/.test(text))) this.work.differs = true;
    const lexer = this.sub(text);
    const { src } = lexer;
    const parts: ShellPart[] = [];
    while (lexer.i < src.length) {
      const ch = src[lexer.i]!;
      const next = src[lexer.i + 1];
      if (ch === "\\") { lexer.i += 2; continue; }
      if (ch === "'") { lexer.i += 1; lexer.until("'", "single quote"); continue; }
      if (ch === "$" && next === "'") { lexer.i += 2; lexer.ansiC(); continue; }
      if (ch === "\"") { lexer.i += 1; parts.push(...lexer.expandingText("\"")); continue; }
      if (processes && (ch === "<" || ch === ">") && next === "(") { lexer.i += 2; parts.push({ kind: "process-sub", body: lexer.nestedList() }); continue; }
      const part = ch === "`" ? lexer.backquote(false) : ch === "$" ? lexer.dollar(false) : undefined;
      if (part === undefined) lexer.i += 1;
      else parts.push(part);
    }
    return nestedBodies(parts);
  }

  private nestedInSum(text: string, quotes = true): ShellToken[][] {
    this.work.sums += 1;
    const nested = quotes && this.ends !== "simple" ? this.nestedInUnquoted(text, false) : this.nestedIn(text);
    this.work.sums -= 1;
    return nested;
  }

  private sub(text: string): Lexer {
    if (this.depth >= MAX_NESTING) {
      this.anomalies.push("nesting too deep");
      return new Lexer("", this.depth + 1, this.anomalies);
    }
    return this.inside(new Lexer(text, this.depth + 1, this.anomalies, {}, this.ends));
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
    while (this.i < src.length && src[this.i] !== "'") this.i += src[this.i] === "\\" ? 2 : 1;
    if (this.i >= src.length) this.anomalies.push("unterminated $'");
    const out = decodeAnsiC(src.slice(start, Math.min(this.i, src.length)));
    this.i += 1;
    const nul = out.indexOf("\0");
    return nul < 0 ? out : out.slice(0, nul);
  }

  /** Index of the `))` that closes an arithmetic body starting at `from`, or -1. `sum`: that of a `$((`. */
  private findArithmeticEnd(from: number, sum = false): number {
    this.closes.of ??= arithmeticCloses(this.src);
    const close = this.endOf(")", from, false, sum); // the body starts after its `((`
    return close >= 0 && this.src[close + 1] === ")" ? close : -1;
  }

  /**
   * Index of the `]`, `}` or `)` that closes the `$[`, the `${` or the second `(` of a sum whose contents start at `from`, or -1.
   * `quoted`: the part stands between double quotes. `sum`: it is a `$((`.
   */
  private endOf(close: "]" | "}" | ")", from: number, quoted = false, sum = false): number {
    const simple = (): number => close === "]" ? this.src.indexOf("]", from) : close === "}" ? this.findBraceEnd(from) : this.closes.of![from - 1]!;
    if (this.ends === "simple") return simple();
    if (this.work.steps > MAX_STEPS) {
      this.anomalies.push("nesting too deep");
      if (!this.searches) return simple();
      this.i = this.src.length; // the search is over
      return -1;
    }
    // A plain `sh` gives a quote no meaning in a `$((…))`, nor a `'` in a quoted `${x:-…}`; it does in `${x%…}`.
    const word = quoted && close === "}" && !/^\w*[%#/]/.test(this.src.slice(from, from + 256));
    const signs = this.ends !== "plain" ? "" : sum ? "'\"" : word ? "'" : "";
    let end = this.search(close, from, signs);
    if (end < 0 && signs !== "'\"") end = this.search(close, from, "'\""); // Bash runs no such line, and zsh gives a quote no meaning there
    if (this.work.steps > MAX_STEPS) this.anomalies.push("nesting too deep");
    if (this.searches || (end >= 0 && this.work.differs)) return end;
    const other = simple();
    if (end < 0) return other; // no shell of this kind ends it
    if (other !== end) this.work.differs = true;
    return end;
  }

  /** What {@link findEnd} finds from `from` on, looked for once. */
  private search(close: "]" | "}" | ")", from: number, signs: string): number {
    const found = (this.closes.found ??= new Map());
    const key = `${close}${signs}${from}`;
    let end = found.get(key);
    if (end === undefined) {
      const search = new Lexer(this.src, this.searches ? this.depth + 1 : 0, [], this.closes, this.ends, true);
      search.work = { ...this.work };
      search.i = from;
      end = search.depth > MAX_SEARCH ? -1 : search.findEnd(close, signs);
      found.set(key, end);
      this.work.early ||= search.work.early;
      // Nothing is looked for behind a part that lies too deep.
      this.work.steps = search.depth > MAX_SEARCH ? MAX_STEPS + 1 : search.work.steps + (end < 0 ? this.src.length : end) - from;
    }
    return end;
  }

  /** Steps over quotes and expansions to the `close` that ends what is open here. A bare `{` opens nothing, a `[` or a `(` in a sum does. The quotes in `signs` have no meaning. */
  private findEnd(close: "]" | "}" | ")", signs: string): number {
    const src = this.src;
    const opens = close === "]" ? "[" : close === ")" ? "(" : undefined;
    this.inParens = close === ")";
    for (let open = 0; this.i < src.length && this.work.steps <= MAX_STEPS;) {
      const ch = src[this.i]!;
      // In a plain `sh` only a `))` ends a sum, so a single `)` is a sign of it.
      if (ch === close && open === 0 && (close !== ")" || this.ends !== "plain" || src[this.i + 1] === ")")) return this.i;
      if (ch === "\\" || (close === ")" && ch === "$" && src[this.i + 1] === "[")) { this.i += 2; continue; } // a `$[` opens nothing in a sum
      if (ch === "'" && !signs.includes(ch)) { this.i += 1; this.until("'", "single quote"); continue; }
      if (ch === "$" && signs === "" && src[this.i + 1] === "'") { this.i += 2; this.ansiC(); continue; }
      if (ch === "\"" && !signs.includes(ch)) { this.i += 1; this.expandingText("\""); continue; }
      if ((ch === "`" || ch === "$") && (ch === "`" ? this.backquote(signs !== "") : this.dollar(signs !== "")) !== undefined) continue;
      if (close === "}" && this.ends === "bash" && (ch === "<" || ch === ">") && src[this.i + 1] === "(") { this.i += 2; this.nestedList(); continue; }
      if (ch === opens) open += 1;
      if (ch === close && open > 0) open -= 1;
      this.i += 1;
    }
    return -1;
  }

  /** Index of the `}` closing a `${` whose contents start at `from`, or -1. */
  private findBraceEnd(from: number): number {
    let depth = 0;
    for (let j = from; j < this.src.length; j += 1) {
      const ch = this.src[j]!;
      if (ch === "\\") { j += 1; continue; }
      if (ch === "'" || ch === "\"") {
        const close = this.src.indexOf(ch, j + 1);
        if (close < 0) return -1;
        j = close;
        continue;
      }
      if (ch === "{") depth += 1;
      if (ch === "}") { if (depth === 0) return j; depth -= 1; }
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
