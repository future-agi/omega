/**
 * Token-level syntax highlighting for fenced code blocks + diff hunks (W4-05). PURE: turns a code
 * block into per-line arrays of typed `SyntaxToken` spans; the `Markdown` component maps each span's
 * `kind` to a color from the ACTIVE theme (theme-aware, and under NO_COLOR every theme color collapses
 * to plain, so the output degrades to unstyled text with nothing lost).
 *
 * Not a full parser — a pragmatic token scanner: per-language keyword/builtin/type sets, comment +
 * string spans (incl. multi-line template/triple-quoted strings and block comments), numbers, and a
 * call-name heuristic. A small built-in language set (guessed from the fence tag) plus a generic
 * fallback for unknown tags. Losslessness is an invariant: the concatenation of a line's token texts
 * equals the original line, and the number of output lines equals the number of input lines.
 */
import { partsOfDiff } from "../diff-lines.js";

export type SyntaxKind =
  | "plain"
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "function"
  | "type"
  | "builtin"
  | "diffAdd"
  | "diffDel"
  | "diffMeta";

export interface SyntaxToken {
  readonly text: string;
  readonly kind: SyntaxKind;
}

/** One highlighted source line as an ordered run of typed spans. */
export type SyntaxLine = readonly SyntaxToken[];

export type LanguageId =
  | "typescript"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "shell"
  | "json"
  | "clike"
  | "diff"
  | "generic";

interface StringSpec {
  /** Opening delimiter (longest first when a language has overlapping openers, e.g. `"""` before `"`). */
  readonly open: string;
  readonly close: string;
  /** Backslash escapes the next char (skips it during the close scan). */
  readonly escape: boolean;
  /** The string may span newlines (templates, raw strings, triple-quotes); otherwise it ends at EOL. */
  readonly multiline: boolean;
}

interface Grammar {
  readonly lineComments: readonly string[];
  readonly blockComment?: readonly [string, string];
  readonly strings: readonly StringSpec[];
  readonly keywords: ReadonlySet<string>;
  readonly builtins?: ReadonlySet<string>;
  readonly types?: ReadonlySet<string>;
  /** Treat a Capitalized identifier (upper first + at least one lowercase) as a type — idiomatic in TS/Go/Rust/etc. */
  readonly capitalizedTypes?: boolean;
}

const set = (...words: string[]): ReadonlySet<string> => new Set(words);

const DOUBLE: StringSpec = { open: '"', close: '"', escape: true, multiline: false };
const SINGLE: StringSpec = { open: "'", close: "'", escape: true, multiline: false };
const TEMPLATE: StringSpec = { open: "`", close: "`", escape: true, multiline: true };
const RAW_BACKTICK: StringSpec = { open: "`", close: "`", escape: false, multiline: true };
const TRIPLE_D: StringSpec = { open: '"""', close: '"""', escape: true, multiline: true };
const TRIPLE_S: StringSpec = { open: "'''", close: "'''", escape: true, multiline: true };

const JS_KEYWORDS = set(
  "const", "let", "var", "function", "return", "if", "else", "for", "while", "do", "switch", "case",
  "default", "break", "continue", "import", "from", "export", "class", "extends", "implements", "new",
  "delete", "typeof", "instanceof", "in", "of", "async", "await", "yield", "try", "catch", "finally",
  "throw", "this", "super", "void", "null", "true", "false", "undefined", "static", "get", "set"
);
const TS_ONLY = set(
  "interface", "type", "enum", "namespace", "declare", "abstract", "public", "private", "protected",
  "readonly", "as", "keyof", "infer", "satisfies", "is", "override"
);
const JS_BUILTINS = set(
  "console", "process", "window", "document", "globalThis", "require", "module", "exports", "Math",
  "JSON", "Promise", "Object", "Array", "String", "Number", "Boolean", "Symbol", "Map", "Set", "Date",
  "RegExp", "Error", "NaN", "Infinity"
);
const TS_TYPES = set(
  "string", "number", "boolean", "void", "any", "unknown", "never", "object", "symbol", "bigint", "null",
  "undefined"
);

const PY_KEYWORDS = set(
  "def", "return", "if", "elif", "else", "for", "while", "break", "continue", "import", "from", "as",
  "class", "pass", "lambda", "with", "yield", "try", "except", "finally", "raise", "async", "await",
  "global", "nonlocal", "del", "assert", "in", "is", "not", "and", "or", "None", "True", "False", "match", "case"
);
const PY_BUILTINS = set(
  "print", "len", "range", "int", "str", "float", "list", "dict", "set", "tuple", "bool", "open", "input",
  "type", "isinstance", "issubclass", "super", "self", "cls", "enumerate", "zip", "map", "filter", "sum",
  "min", "max", "abs", "sorted", "repr", "format", "hasattr", "getattr", "setattr"
);

const GO_KEYWORDS = set(
  "package", "import", "func", "return", "if", "else", "for", "range", "switch", "case", "default",
  "break", "continue", "var", "const", "type", "struct", "interface", "map", "chan", "go", "defer",
  "select", "fallthrough", "goto", "nil", "true", "false", "iota"
);
const GO_BUILTINS = set("make", "new", "len", "cap", "append", "copy", "delete", "panic", "recover", "print", "println", "close");
const GO_TYPES = set(
  "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr",
  "float32", "float64", "complex64", "complex128", "string", "bool", "byte", "rune", "error", "any"
);

const RUST_KEYWORDS = set(
  "fn", "let", "mut", "const", "static", "return", "if", "else", "match", "for", "while", "loop", "break",
  "continue", "struct", "enum", "trait", "impl", "mod", "use", "pub", "crate", "self", "super", "as", "where",
  "move", "ref", "dyn", "async", "await", "unsafe", "extern", "type", "true", "false", "in"
);
const RUST_BUILTINS = set("println", "print", "eprintln", "eprint", "format", "vec", "panic", "assert", "assert_eq", "write", "writeln");
const RUST_TYPES = set(
  "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64",
  "bool", "char", "str", "String", "Vec", "Option", "Result", "Box", "Some", "None", "Ok", "Err", "Self"
);

const SHELL_KEYWORDS = set(
  "if", "then", "elif", "else", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", "function",
  "select", "time", "return", "break", "continue"
);
const SHELL_BUILTINS = set(
  "echo", "cd", "export", "source", "read", "printf", "set", "unset", "local", "exit", "test", "alias",
  "eval", "exec", "trap", "shift", "pushd", "popd", "declare", "readonly", "let", "true", "false"
);

const CLIKE_KEYWORDS = set(
  "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "return", "class",
  "struct", "enum", "union", "public", "private", "protected", "static", "const", "final", "void", "new",
  "delete", "try", "catch", "finally", "throw", "throws", "import", "package", "namespace", "using", "template",
  "typename", "virtual", "override", "extends", "implements", "interface", "this", "super", "null", "nullptr",
  "true", "false", "sizeof", "typedef", "auto"
);
const CLIKE_TYPES = set(
  "int", "char", "float", "double", "void", "bool", "long", "short", "unsigned", "signed", "size_t", "string",
  "wchar_t", "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t"
);

const JSON_KEYWORDS = set("true", "false", "null");

const GENERIC_KEYWORDS = set(
  "const", "let", "var", "function", "fn", "def", "return", "if", "else", "elif", "for", "while", "do",
  "switch", "case", "match", "break", "continue", "import", "from", "export", "package", "use", "class",
  "struct", "enum", "interface", "type", "trait", "impl", "pub", "public", "private", "async", "await",
  "new", "try", "catch", "except", "finally", "throw", "raise", "with", "yield", "in", "of", "as", "and",
  "or", "not", "is", "None", "True", "False", "null", "true", "false", "void", "this", "self", "super"
);

const GRAMMARS: Readonly<Record<Exclude<LanguageId, "diff">, Grammar>> = {
  typescript: { lineComments: ["//"], blockComment: ["/*", "*/"], strings: [TEMPLATE, DOUBLE, SINGLE], keywords: new Set([...JS_KEYWORDS, ...TS_ONLY]), builtins: JS_BUILTINS, types: TS_TYPES, capitalizedTypes: true },
  javascript: { lineComments: ["//"], blockComment: ["/*", "*/"], strings: [TEMPLATE, DOUBLE, SINGLE], keywords: JS_KEYWORDS, builtins: JS_BUILTINS, capitalizedTypes: true },
  python: { lineComments: ["#"], strings: [TRIPLE_D, TRIPLE_S, DOUBLE, SINGLE], keywords: PY_KEYWORDS, builtins: PY_BUILTINS, capitalizedTypes: true },
  go: { lineComments: ["//"], blockComment: ["/*", "*/"], strings: [RAW_BACKTICK, DOUBLE, SINGLE], keywords: GO_KEYWORDS, builtins: GO_BUILTINS, types: GO_TYPES, capitalizedTypes: true },
  rust: { lineComments: ["//"], blockComment: ["/*", "*/"], strings: [DOUBLE], keywords: RUST_KEYWORDS, builtins: RUST_BUILTINS, types: RUST_TYPES, capitalizedTypes: true },
  shell: { lineComments: ["#"], strings: [DOUBLE, SINGLE], keywords: SHELL_KEYWORDS, builtins: SHELL_BUILTINS },
  json: { lineComments: [], strings: [DOUBLE], keywords: JSON_KEYWORDS },
  clike: { lineComments: ["//"], blockComment: ["/*", "*/"], strings: [DOUBLE, SINGLE], keywords: CLIKE_KEYWORDS, types: CLIKE_TYPES, capitalizedTypes: true },
  generic: { lineComments: ["//", "#", "--"], blockComment: ["/*", "*/"], strings: [TEMPLATE, DOUBLE, SINGLE], keywords: GENERIC_KEYWORDS }
};

/** Fence-tag aliases → a canonical language id. First whitespace-delimited token of the info string wins. */
const ALIASES: Readonly<Record<string, LanguageId>> = {
  ts: "typescript", tsx: "typescript", typescript: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", javascript: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
  py: "python", python: "python", python3: "python",
  go: "go", golang: "go",
  rs: "rust", rust: "rust",
  sh: "shell", bash: "shell", zsh: "shell", shell: "shell", ksh: "shell", console: "shell", shellsession: "shell",
  json: "json", json5: "json", jsonc: "json",
  c: "clike", h: "clike", cpp: "clike", "c++": "clike", cc: "clike", cxx: "clike", hpp: "clike", hxx: "clike",
  java: "clike", cs: "clike", csharp: "clike", kt: "clike", kotlin: "clike", swift: "clike", scala: "clike", dart: "clike",
  diff: "diff", patch: "diff", udiff: "diff"
};

/**
 * Guess a language from a fence info string (`ts`, `python`, `diff`, `js title="x"`, …). Case- and
 * dot-insensitive; only the first token matters; unknown tags fall back to `generic` (which still tints
 * strings/numbers/comments/common keywords, so an untagged block is never left flat).
 */
export function guessLanguage(tag: string): LanguageId {
  const first = tag.trim().toLowerCase().split(/[\s,]+/)[0] ?? "";
  const key = first.replace(/^\./, "");
  if (key.length === 0) return "generic";
  return ALIASES[key] ?? "generic";
}

// ── Scanner ───────────────────────────────────────────────────────────────

const WORD_RE = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const NUMBER_RE = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?)/y;

/** Find the index just past the end of a string literal starting at `start` (or EOL/EOF for non-multiline). */
function scanStringEnd(source: string, start: number, spec: StringSpec, n: number): number {
  let i = start + spec.open.length;
  while (i < n) {
    if (spec.escape && source[i] === "\\") { i += 2; continue; }
    if (source.startsWith(spec.close, i)) return i + spec.close.length;
    if (!spec.multiline && source[i] === "\n") return i;
    i += 1;
  }
  return n;
}

/** Classify a bare identifier: keyword > builtin > known-type > Capitalized-type > call-name > plain. */
function classifyWord(word: string, source: string, after: number, g: Grammar): SyntaxKind {
  if (g.keywords.has(word)) return "keyword";
  if (g.builtins?.has(word)) return "builtin";
  if (g.types?.has(word)) return "type";
  if (g.capitalizedTypes === true && /^[A-Z]/.test(word) && /[a-z]/.test(word)) return "type";
  let j = after;
  while (j < source.length && (source[j] === " " || source[j] === "\t")) j += 1;
  if (source[j] === "(") return "function";
  return "plain";
}

/** Classify a whole diff line (used when the fence tag is `diff`/`patch`). */
function classifyDiffLine(line: string): SyntaxKind {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ") || line.startsWith("index ")) return "diffMeta";
  if (line.startsWith("+")) return "diffAdd";
  if (line.startsWith("-")) return "diffDel";
  return "plain";
}

/**
 * Highlight a code block (given as its already-split body lines) for one language. Returns exactly one
 * token array per input line — multi-line strings/comments carry their `string`/`comment` kind across the
 * newline. Lossless: `out[k].map(t => t.text).join("")` reconstructs `lines[k]` (with a possible empty
 * array for a blank line, which the renderer shows as a single space).
 */
export function highlightLines(lines: readonly string[], langId: LanguageId): SyntaxToken[][] {
  const out: SyntaxToken[][] = [];
  let cur: SyntaxToken[] = [];

  if (langId === "diff") {
    const parts = partsOfDiff(lines);
    for (const [at, line] of lines.entries()) {
      const kind = parts[at] === "add" ? "diffAdd" : parts[at] === "del" ? "diffDel" : classifyDiffLine(line);
      out.push(line.length > 0 ? [{ text: line, kind }] : []);
    }
    return out;
  }

  const g = GRAMMARS[langId];
  const source = lines.join("\n");
  const n = source.length;
  const strings = [...g.strings].sort((a, b) => b.open.length - a.open.length);

  let plain = "";
  // Append text that may contain newlines, distributing spans across output lines by the `\n` boundaries.
  const emit = (text: string, kind: SyntaxKind): void => {
    let start = 0;
    for (let k = 0; k < text.length; k += 1) {
      if (text[k] === "\n") {
        if (k > start) cur.push({ text: text.slice(start, k), kind });
        out.push(cur);
        cur = [];
        start = k + 1;
      }
    }
    if (start < text.length) cur.push({ text: text.slice(start), kind });
  };
  const flushPlain = (): void => { if (plain.length > 0) { emit(plain, "plain"); plain = ""; } };

  let i = 0;
  while (i < n) {
    const ch = source[i]!;

    // Newlines flow through the plain buffer so `emit` splits them into line boundaries.
    if (ch === "\n") { plain += "\n"; i += 1; continue; }

    // Line comment (to EOL).
    let handled = false;
    for (const lc of g.lineComments) {
      if (source.startsWith(lc, i)) {
        flushPlain();
        const nl = source.indexOf("\n", i);
        const end = nl === -1 ? n : nl;
        emit(source.slice(i, end), "comment");
        i = end;
        handled = true;
        break;
      }
    }
    if (handled) continue;

    // Block comment (may span lines).
    if (g.blockComment !== undefined && source.startsWith(g.blockComment[0], i)) {
      flushPlain();
      const ci = source.indexOf(g.blockComment[1], i + g.blockComment[0].length);
      const end = ci === -1 ? n : ci + g.blockComment[1].length;
      emit(source.slice(i, end), "comment");
      i = end;
      continue;
    }

    // String literal.
    let strHit = false;
    for (const spec of strings) {
      if (source.startsWith(spec.open, i)) {
        flushPlain();
        const end = scanStringEnd(source, i, spec, n);
        emit(source.slice(i, end), "string");
        i = end;
        strHit = true;
        break;
      }
    }
    if (strHit) continue;

    // Number literal (only at a digit, or a dot immediately before a digit).
    if ((ch >= "0" && ch <= "9") || (ch === "." && (() => { const d = source[i + 1]; return d !== undefined && d >= "0" && d <= "9"; })())) {
      NUMBER_RE.lastIndex = i;
      const m = NUMBER_RE.exec(source);
      if (m !== null && m.index === i && m[0].length > 0) {
        flushPlain();
        emit(m[0], "number");
        i += m[0].length;
        continue;
      }
    }

    // Identifier / keyword / builtin / type / call.
    if (/[A-Za-z_$]/.test(ch)) {
      WORD_RE.lastIndex = i;
      const m = WORD_RE.exec(source);
      if (m !== null && m.index === i) {
        const word = m[0];
        flushPlain();
        emit(word, classifyWord(word, source, i + word.length, g));
        i += word.length;
        continue;
      }
    }

    // Anything else (operators, punctuation, whitespace) accumulates as plain.
    plain += ch;
    i += 1;
  }
  flushPlain();
  out.push(cur);
  return out;
}
