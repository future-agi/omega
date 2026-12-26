/**
 * Writes a line with brackets, `if` and `for` as the plain commands in it, one after the other, so that a yes for a plain command
 * counts there too: `for i in 1 2; do touch f$i; done` is `touch f1; touch f2`. Both ways of an `if` count as run. What is
 * not certain has no plain form, and such a line is asked about each time: `while`, a function, a pattern or an unknown value in
 * a loop, a `cd` in one part of a line, and everything that plain-command-line.ts does not read.
 */
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

type Token = { readonly word: string } | { readonly sign: string };

const LONGEST_LINE = 4_000;
const LONGEST_FORM = 16_000;
const MOST_VALUES = 64;
/** Names that mean something to a shell, or to the programs it starts: a loop over one of them changes more than the loop. */
const HAS_A_MEANING =
  /path|ifs|env|argv|prompt|opts|options|shell|home|pwd|pager|editor|browser|preload|^(?:ld|dyld|git|bash|perl|python|ruby|node|npm|lc|less|grep|ls|zsh|posix)_|^ps\d|^(?:aliases|builtins|commands|functions|history|modules|parameters|reswords|signals|status|widgets|pipestatus|lang|term|random|seconds|reply|_)$/iu;
/** A value of a loop that means the same with and without quotes. */
const PLAIN_VALUE = /^[\w./@%+:,][\w./@%+:,-]*$/u;
const RANGE = /^\{(0|[1-9]\d{0,3})\.\.(0|[1-9]\d{0,3})\}$/u;
/** `$name` and `${name}`, always to the end of the name: a word that can be read in two ways takes very long when it is long. */
const VALUE = String.raw`\$(?:\w+(?!\w)|\{\w+\})`;
const PLAIN_SIGN = String.raw`[\w./=!:@%+,*?-]`;
/** A word of a test. It names or compares something and starts nothing. */
const TEST_WORD = new RegExp(
  String.raw`^(?:${PLAIN_SIGN}|"[^"\x60$\\]*"|'[^']*'|${VALUE}|"${VALUE}(?:${PLAIN_SIGN}*${VALUE})*")+$`,
  "u",
);
/** The shell puts the names of files there, except between `[[` and `]]`: then nobody knows what the test says. */
const NAMES_FILES = /[*?]/u;
/** Their operands are read once more, as arithmetic or as the name of a variable. */
const READS_AGAIN = /^-(?:v|R|eq|ne|lt|le|gt|ge)$/u;
const MOVES = /^(?:cd|pushd|popd)$/u;
/** Words of the shell's grammar that begin or end something that is not read here. */
const OTHER_GRAMMAR =
  /^(?:while|until|do|done|then|elif|else|fi|case|esac|select|function|coproc|in|\})$/u;

/** The words and signs of a line, each word with its quotes. Undefined for a line with a sign that is not read here. */
function tokensOf(line: string): readonly Token[] | undefined {
  const tokens: Token[] = [];
  let word = "";
  const endWord = (): void => {
    if (word !== "") tokens.push({ word });
    word = "";
  };
  for (let at = 0; at < line.length; at += 1) {
    const sign = line[at]!;
    const next = line[at + 1] ?? "";
    if (sign === "'" || sign === '"') {
      const end = line.indexOf(sign, at + 1);
      const text = line.slice(at, end + 1);
      if (end < 0 || (sign === '"' && regExpTest(/[`\\]|\$\(/u, text))) return undefined;
      word += text;
      at = end;
    } else if ("`\\<".includes(sign) || (sign === "#" && word === "")) return undefined;
    else if (sign === " " || sign === "\t") endWord();
    else if (sign === "&" && next !== "&" && (next === ">" || word.endsWith(">"))) word += sign;
    else if (";|&\n()".includes(sign)) {
      if (sign === "(" && word !== "") return undefined; // `$(`, `f()` and `a=(`
      endWord();
      const isTwo = (sign === "|" || sign === "&") && next === sign;
      if (
        !isTwo &&
        (sign === "&" || (sign === "|" && next === "&") || (sign === ";" && next === ";"))
      )
        return undefined;
      tokens.push({ sign: isTwo ? sign + next : sign });
      if (isTwo) at += 1;
    } else word += sign;
  }
  endWord();
  return tokens;
}

class Reader {
  /** Brackets, conditions and loops that were read. */
  parts = 0;
  moves = false;
  /** The most values that one loop has. */
  values = 0;
  /** What such a part prints goes through a pipe into the next command. */
  isPiped = false;
  private at = 0;
  /** The variables of the loops around the place that is read. */
  private readonly names: string[] = [];

  constructor(private readonly tokens: readonly Token[]) {}

  /** The plain form of all of it. */
  whole(): string | undefined {
    const form = this.list([]);
    if (form === undefined || this.at < this.tokens.length || this.parts === 0) return undefined;
    // A `cd` counts to the end of its brackets, so it is read only where they hold the whole line and nothing else.
    return this.moves && !(this.parts === 1 && this.isOneGroup()) ? undefined : form;
  }

  private isOneGroup(): boolean {
    const [first] = this.tokens;
    const last = this.tokens.at(-1);
    if (first === undefined || last === undefined) return false;
    return "sign" in first
      ? first.sign === "(" && "sign" in last && last.sign === ")"
      : first.word === "{" && "word" in last && last.word === "}";
  }

  private sign(): string | undefined {
    const token = this.tokens[this.at];
    return token !== undefined && "sign" in token ? token.sign : undefined;
  }

  private word(): string | undefined {
    const token = this.tokens[this.at];
    return token !== undefined && "word" in token ? token.word : undefined;
  }

  /** Goes past `word`, or says that something else stands there. */
  private takes(word: string): boolean {
    if (this.word() !== word) return false;
    this.at += 1;
    return true;
  }

  private skipLines(): void {
    while (this.sign() === "\n") this.at += 1;
  }

  /** Commands up to one of `ends`, a closing bracket or the end of the line. */
  private list(ends: readonly string[]): string | undefined {
    let form = "";
    let before = ";";
    for (;;) {
      this.skipLines();
      const word = this.word();
      if (
        this.at >= this.tokens.length ||
        this.sign() === ")" ||
        (word !== undefined && ends.includes(word))
      )
        return form === "" || (before !== ";" && before !== "\n") ? undefined : form;
      const had = this.parts;
      const one = this.command();
      if (one === undefined) return undefined;
      const isPart = this.parts > had;
      const by = this.sign() ?? "";
      // Text that goes through a pipe into such a part is not followed.
      if ((this.word() !== undefined && !ends.includes(this.word()!)) || (isPart && before === "|"))
        return undefined;
      if (isPart && by === "|") this.isPiped = true;
      const joins = isPart || before === ";" || before === "\n" ? "; " : ` ${before} `;
      form += form === "" ? one : `${joins}${one}`;
      if (form.length > LONGEST_FORM) return undefined;
      // Behind a part `&&` and `||` count as `;`: what follows runs, or it does not.
      before = isPart && by !== ")" && by !== "" && by !== "|" ? ";" : by;
      if (by === "" || by === ")") {
        before = ";";
        continue;
      }
      this.at += 1;
      if (isPart && (by === "&&" || by === "||")) {
        this.skipLines();
        if (this.at >= this.tokens.length || (this.sign() !== undefined && this.sign() !== "("))
          return undefined;
      }
    }
  }

  private command(): string | undefined {
    if (this.sign() === "(") {
      this.at += 1;
      const inside = this.list([]);
      if (inside === undefined || this.sign() !== ")") return undefined;
      this.at += 1;
      this.parts += 1;
      return inside;
    }
    if (this.takes("!")) return this.command();
    if (this.takes("{")) {
      const inside = this.list(["}"]);
      this.parts += 1;
      return inside !== undefined && this.takes("}") ? inside : undefined;
    }
    if (this.takes("if")) return this.condition();
    if (this.takes("for")) return this.loop();
    return this.simple();
  }

  private condition(): string | undefined {
    const forms: (string | undefined)[] = [];
    do {
      forms.push(this.list(["then"]));
      if (!this.takes("then")) return undefined;
      forms.push(this.list(["elif", "else", "fi"]));
    } while (this.takes("elif"));
    if (this.takes("else")) forms.push(this.list(["fi"]));
    this.parts += 1;
    return forms.includes(undefined) || !this.takes("fi") ? undefined : forms.join("; ");
  }

  private loop(): string | undefined {
    const name = this.word();
    this.at += 1;
    if (name === undefined || !regExpTest(/^[A-Za-z_]\w*$/u, name) || !this.takes("in"))
      return undefined;
    if (regExpTest(HAS_A_MEANING, name) || process.env[name] !== undefined) return undefined;
    // Behind an inner loop of the same name the variable keeps the last value of that one.
    if (this.names.includes(name)) return undefined;
    const values: string[] = [];
    for (let word = this.word(); word !== undefined; word = this.word()) {
      const some = valuesOf(word);
      if (some === undefined || values.push(...some) > MOST_VALUES) return undefined;
      this.at += 1;
    }
    const end = this.sign();
    if (values.length === 0 || (end !== ";" && end !== "\n")) return undefined;
    this.values = Math.max(this.values, values.length);
    this.at += 1;
    this.skipLines();
    if (!this.takes("do")) return undefined;
    this.names.push(name);
    const body = this.list(["done"]);
    this.names.pop();
    this.parts += 1;
    if (body === undefined || !this.takes("done") || givesValue(body, name)) return undefined;
    const form = values.map((value) => withValue(body, name, value)).join("; ");
    return form.length > LONGEST_FORM ? undefined : form;
  }

  /** One command as it stands. A test only looks, whatever it says, so it is `true`. */
  private simple(): string | undefined {
    const words: string[] = [];
    for (let word = this.word(); word !== undefined; word = this.word()) {
      words.push(word);
      this.at += 1;
    }
    const [program, ...rest] = words;
    if (program === undefined || regExpTest(OTHER_GRAMMAR, program)) return undefined;
    // `printf -v NAME` sets a variable.
    if (program === "printf" && rest[0]?.startsWith("-") === true) return undefined;
    if (regExpTest(MOVES, program)) this.moves = true;
    const closes = program === "[" ? "]" : program === "[[" ? "]]" : undefined;
    if (closes === undefined && program !== "test") return words.join(" ");
    const operands = closes === undefined ? rest : rest.slice(0, -1);
    const isKnown = operands.every(
      (word) =>
        regExpTest(TEST_WORD, word) &&
        !regExpTest(READS_AGAIN, word) &&
        (closes === "]]" || !regExpTest(NAMES_FILES, regExpReplace(word, /'[^']*'|"[^"]*"/gu, ""))),
    );
    return isKnown && (closes === undefined || rest.at(-1) === closes) ? "true" : undefined;
  }
}

/** What a word gives the variable of a loop. */
function valuesOf(word: string): readonly string[] | undefined {
  const range = regExpExec(RANGE, word);
  if (range !== null) {
    const [from, to] = [Number(range[1]), Number(range[2])];
    if (Math.abs(to - from) >= MOST_VALUES) return undefined;
    return Array.from({ length: Math.abs(to - from) + 1 }, (_, index) =>
      String(from + (to < from ? -index : index)),
    );
  }
  const text = regExpExec(/^(["'])(.*)\1$/su, word)?.[2] ?? word;
  return regExpTest(PLAIN_VALUE, text) ? [text] : undefined;
}

/** Whether something in the loop may give its variable another value: `read f`, `f=x`. */
const givesValue = (body: string, name: string): boolean =>
  body
    .split(/[\s;"']+/u)
    .some(
      (word) =>
        word === name ||
        (regExpTest(/^\w+(?:=|\+=|\[)/u, word) && regExpExec(/^\w+/u, word)?.[0] === name),
    );

/**
 * `text` with `value` for `$name`. In single quotes a `$` is only a sign. Other variables get their brackets, so that no value grows
 * into a name: `$a$b` with `x` for `b` is `${a}x`.
 */
function withValue(text: string, name: string, value: string): string {
  const fill = (part: string): string =>
    regExpReplace(
      part,
      /\$(?:(\w+)|\{(\w+)\})/gu,
      (_all: string, plain?: string, braced?: string) =>
        (plain ?? braced) === name ? value : `\${${plain ?? braced}}`,
    );
  return regExpReplace(text, /'[^']*'|"[^"]*"|[^'"]+/gu, (part: string) =>
    part.startsWith("'") ? part : fill(part),
  );
}

export interface Unrolled {
  /** The plain commands, one after the other. */
  readonly form: string;
  /** The most values that one loop of the line has. */
  readonly values: number;
  /** What brackets, an `if` or a loop print goes through a pipe into the next command; in the form only the last command does. */
  readonly isPiped: boolean;
}

/** The plain form of `line`; undefined when it has none, or when the line is plain already. */
export function unrolled(line: string): Unrolled | undefined {
  if (line.length > LONGEST_LINE) return undefined;
  const tokens = tokensOf(line);
  if (tokens === undefined) return undefined;
  const reader = new Reader(tokens);
  const form = reader.whole();
  return form === undefined ? undefined : { form, values: reader.values, isPiped: reader.isPiped };
}

/** The same for a line in which nothing goes from one part to the next. */
export function unrolledLine(line: string): string | undefined {
  const found = unrolled(line);
  return found?.isPiped === false ? found.form : undefined;
}
