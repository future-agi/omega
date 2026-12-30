/**
 * Pure LaTeX-subset → unicode for chat math (W4-07). Turns the common TeX people actually type in
 * answers — inline `$…$` or `\(…\)`, display `$$…$$` or `\[…\]` — into readable unicode (Greek, operators, arrows,
 * super/subscripts, best-effort fractions/roots) so a terminal with no math engine still reads the
 * formula, while a terminal-safe fallback keeps everything honest.
 *
 * Two hard invariants, both tested:
 *   1. NEVER throws — any malformed/partial LaTeX returns a best-effort string, never an exception.
 *   2. NEVER mangles a non-math `$` — currency like `$20,000 and $30,000` stays literal. Inline math
 *      is admitted only under the conservative pandoc rule (opener followed by non-space, closer
 *      preceded by non-space and not followed by a digit), so `$` used as a dollar sign is left alone.
 * An unknown command (`\notacommand`) degrades to its raw source — the reader sees the LaTeX verbatim
 * rather than a wrong glyph or a dropped token. What an answer shows goes through {@link formulaText}: signs
 * get their spaces, and an exponent without a small form reads `x^(a + β)`.
 *
 * String-only + Ink-free so it unit-tests without a renderer; the `Markdown` component turns the
 * output into `<Text>`.
 */

import { INLINE_MARKS } from "./inline-marks.js";

// ── Symbol tables (command name WITHOUT the leading backslash) ────────────────

/** Greek letters + the operators/relations/arrows/sets that show up in everyday prose math. */
const SYMBOLS: Record<string, string> = {
  // lowercase greek
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ",
  eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν",
  xi: "ξ", omicron: "ο", pi: "π", varpi: "ϖ", rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς",
  tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  // uppercase greek
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ",
  Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  // binary operators
  times: "×", div: "÷", pm: "±", mp: "∓", cdot: "·", ast: "∗", star: "⋆", circ: "∘",
  bullet: "•", oplus: "⊕", ominus: "⊖", otimes: "⊗", odot: "⊙", wedge: "∧", land: "∧",
  vee: "∨", lor: "∨", neg: "¬", lnot: "¬", setminus: "∖",
  // relations
  leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈", equiv: "≡",
  cong: "≅", sim: "∼", simeq: "≃", propto: "∝", ll: "≪", gg: "≫", doteq: "≐",
  // arrows
  rightarrow: "→", to: "→", longrightarrow: "→", leftarrow: "←", gets: "←", longleftarrow: "←",
  leftrightarrow: "↔", Rightarrow: "⇒", implies: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔",
  iff: "⇔", mapsto: "↦", uparrow: "↑", downarrow: "↓", nearrow: "↗", searrow: "↘",
  // sets / logic
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
  cup: "∪", cap: "∩", emptyset: "∅", varnothing: "∅", forall: "∀", exists: "∃", nexists: "∄",
  complement: "∁", mid: "∣", parallel: "∥", perp: "⊥", angle: "∠",
  // big operators + misc
  sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭", oint: "∮",
  infty: "∞", partial: "∂", nabla: "∇", hbar: "ℏ", ell: "ℓ", Re: "ℜ", Im: "ℑ", aleph: "ℵ",
  prime: "′", deg: "°", degree: "°", cdots: "⋯", ldots: "…", dots: "…", vdots: "⋮", ddots: "⋱",
  langle: "⟨", rangle: "⟩", lceil: "⌈", rceil: "⌉", lfloor: "⌊", rfloor: "⌋",
  leqslant: "≤", geqslant: "≥", Longrightarrow: "⇒", Longleftrightarrow: "⇔", longleftrightarrow: "↔",
  lvert: "|", rvert: "|", vert: "|", lVert: "‖", rVert: "‖", Vert: "‖", lbrace: "{", rbrace: "}",
  cdotp: "·", dotsc: "…", dotsb: "⋯", therefore: "∴", because: "∵", triangle: "△", top: "⊤", bot: "⊥",
  // blackboard shortcuts used bare (also handled via \mathbb{X})
  Reals: "ℝ", Complex: "ℂ", Natural: "ℕ"
};

/** Whitespace/formatting commands that carry no glyph — collapse to a space (or nothing). A control
 *  word does NOT swallow the following source space (readability > TeX-exact), so each command maps
 *  to at most one space and any literal source spacing is preserved as-is. */
const SPACING: Record<string, string> = { quad: " ", qquad: "  ", ",": " ", ";": " ", ":": " ", "!": "", " ": " " };

/** Named blackboard-bold letters (the ones with a dedicated code point); others fall back to the plain letter. */
const BLACKBOARD: Record<string, string> = { C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ" };

/** Font/text wrappers whose only job is styling — we keep the inner text (converted), drop the styling. */
const UNWRAP_COMMANDS = new Set(["text", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "textbf", "textit", "operatorname", "mathnormal", "textrm", "boldsymbol", "boxed"]);
/** Of these, the ones that hold words: a hyphen in them is no minus. */
const WORD_COMMANDS = new Set(["text", "textbf", "textit", "textrm", "operatorname", "mathrm"]);

/** Functions written as their name. What stands behind one of the first is its argument. */
const FUNCTIONS = new Set(["arccos", "arcsin", "arctan", "arg", "cos", "cosh", "cot", "coth", "csc", "det", "dim", "exp", "ker", "lg", "ln", "log", "Pr", "sec", "sin", "sinh", "tan", "tanh"]);
const LIMITS = new Set(["gcd", "inf", "lim", "liminf", "limsup", "max", "min", "sup"]);

/** A mark over one letter; over more than one it is written `bar(x + y)`. */
const ACCENTS = new Map([["bar", "\u0304"], ["overline", "\u0304"], ["hat", "\u0302"], ["widehat", "\u0302"], ["tilde", "\u0303"], ["widetilde", "\u0303"], ["vec", "\u20d7"], ["dot", "\u0307"], ["ddot", "\u0308"]]);

/** Sizes and layout: nothing to read. */
const LAYOUT_COMMANDS = new Set(["displaystyle", "textstyle", "scriptstyle", "limits", "nolimits", "nonumber", "notag", "middle", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "biggl", "biggr", "Biggl", "Biggr"]);

/** Signs that stand between two sides, always with a space on each side. */
const RELATIONS = new Set([..."∣=<>≤≥≠≈≡≅∼≃∝≪≫≐→←↔⇒⇐⇔↦∈∉∋⊂⊆⊃⊇"]);
/** The sign that says not, for the signs that have one. */
const NEGATED = new Map([["=", "≠"], ["∈", "∉"], ["<", "≮"], [">", "≯"], ["≡", "≢"], ["⊂", "⊄"], ["⊆", "⊈"], ["∣", "∤"], ["≤", "≰"], ["≥", "≱"], ["∃", "∄"], ["∼", "≁"], ["≈", "≉"]]);
/** Signs that belong to what follows: `\Delta x` is `Δx`, `\lVert v` is `‖v`. */
const PREFIX_SIGNS = new Set(["Delta", "nabla", "partial", "neg", "lnot", "lVert", "lvert", "langle", "lfloor", "lceil", "forall", "exists", "nexists", "angle"]);
/** Signs between two operands; `-` and `±` can also stand before one. */
const BINARY_SIGNS = new Set([..."+-±∓×÷·∘∗∪∩⊕⊖⊗∧∨∖"]);

// ── Super/subscript maps ─────────────────────────────────────────────────────

const SUPERSCRIPT: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "n": "ⁿ", "i": "ⁱ",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ", e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ", j: "ʲ", k: "ᵏ", l: "ˡ",
  m: "ᵐ", o: "ᵒ", p: "ᵖ", r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ", v: "ᵛ", w: "ʷ", x: "ˣ", y: "ʸ", z: "ᶻ",
  T: "ᵀ", "∘": "°", "′": "′", "*": "∗", "∗": "∗"
};

const SUBSCRIPT: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", o: "ₒ",
  p: "ₚ", r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ"
};

/** Map every code point of `s` through `table`; `null` if any code point has no mapping (caller degrades). */
function toScript(s: string, table: Record<string, string>): string | null {
  let out = "";
  for (const ch of s) {
    const mapped = table[ch];
    if (mapped === undefined) return null;
    out += mapped;
  }
  return out;
}

const SMALL_SIGNS = [...Object.values(SUPERSCRIPT), ...Object.values(SUBSCRIPT)].join("");
/** A number, a letter with its marks and small signs, or something already in brackets. */
const ONE_PIECE_RE = new RegExp(`^(?:\\d+(?:[.,]\\d+)*|\\p{L}[\\p{M}′]*[${SMALL_SIGNS}]*|\\([^()]*\\))$`, "u");

/** `dy`, `∂f`, `d²y`: over another of them it is a derivative, `dy/dx`. */
const DIFFERENTIAL_RE = new RegExp(`^[d∂][²³ⁿ]?(?:\\p{L}[${SMALL_SIGNS}]*)?$`, "u");

/** Wrap in parens only when the piece is more than one visible glyph — `1/2`, but `(a+b)/c`; on the screen `10/4` and `x²/2` too. */
function paren(s: string, screen = false): string {
  return [...s].length > 1 && !(screen && ONE_PIECE_RE.test(s)) ? `(${s})` : s;
}

// ── Argument reader ──────────────────────────────────────────────────────────

interface ArgRead {
  /** Inner content with any wrapping braces removed. */
  readonly raw: string;
  /** The exact source consumed (incl. braces) — used to reproduce raw source on degrade. */
  readonly text: string;
  /** Index just past the consumed argument. */
  readonly next: number;
}

/**
 * Read one LaTeX argument starting at `pos`: a `{ … }` group (brace-balanced), a `\command`, or a
 * single character. Returns `null` only when `pos` is past the end. Never throws.
 */
function readArg(src: string, pos: number): ArgRead | null {
  if (pos >= src.length) return null;
  const ch = src[pos]!;
  if (ch === "{") {
    let depth = 1;
    let j = pos + 1;
    while (j < src.length && depth > 0) {
      const c = src[j]!;
      if (c === "\\") { j += 2; continue; } // an escaped char never changes brace depth
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      if (depth === 0) break;
      j += 1;
    }
    const inner = src.slice(pos + 1, j);
    const end = j < src.length ? j + 1 : j; // consume the closing brace when present
    return { raw: inner, text: src.slice(pos, end), next: end };
  }
  if (ch === "\\") {
    const m = /^\\[a-zA-Z]+/.exec(src.slice(pos));
    if (m !== null) {
      const end = pos + m[0].length;
      return { raw: m[0], text: m[0], next: end };
    }
    // control symbol like `\,` — take the backslash + next char
    const end = Math.min(pos + 2, src.length);
    return { raw: src.slice(pos, end), text: src.slice(pos, end), next: end };
  }
  return { raw: ch, text: ch, next: pos + 1 };
}

// ── Composite commands ───────────────────────────────────────────────────────

/** `\frac{a}{b}` (and `\dfrac`/`\tfrac`) → `a/b`, parenthesizing multi-glyph parts. */
function readFraction(src: string, pos: number, screen: boolean): { out: string; next: number } | null {
  const num = readArg(src, pos);
  if (num === null) return null;
  const den = readArg(src, num.next);
  // The lower part of a formula that is still arriving.
  if (den === null) return screen ? { out: `${paren(latexToUnicode(num.raw, true).trim(), true)} / …`, next: num.next } : null;
  const [upper, lower] = [num, den].map((part) => latexToUnicode(part.raw, screen).trim()) as [string, string];
  if (screen && DIFFERENTIAL_RE.test(upper) && DIFFERENTIAL_RE.test(lower)) return { out: `${upper}/${lower}`, next: den.next };
  const a = paren(upper, screen);
  const b = paren(lower, screen);
  const slash = screen && (a.startsWith("(") || b.startsWith("(")) ? " / " : "/";
  return { out: `${a}${slash}${b}`, next: den.next };
}

/** `\sqrt{x}` → `√x`; `\sqrt[3]{x}` → `∛x`; other indices → best-effort `ⁿ√`. */
function readRoot(src: string, pos: number, screen: boolean): { out: string; next: number } | null {
  let p = pos;
  let index: string | undefined;
  if (src[p] === "[") {
    const close = src.indexOf("]", p);
    if (close !== -1) { index = src.slice(p + 1, close).trim(); p = close + 1; }
  }
  const rad = readArg(src, p);
  if (rad === null) return null;
  const inner = latexToUnicode(rad.raw, screen).trim();
  // `√x²` would be read as the root of x, squared.
  const body = paren(inner, screen && /^(?:[\d.,]+|\([^()]*\))$/u.test(inner));
  if (index === undefined) return { out: `√${body}`, next: rad.next };
  if (index === "2") return { out: `√${body}`, next: rad.next };
  if (index === "3") return { out: `∛${body}`, next: rad.next };
  if (index === "4") return { out: `∜${body}`, next: rad.next };
  const sup = toScript(index, SUPERSCRIPT);
  return { out: `${sup ?? index}√${body}`, next: rad.next };
}

/** `\mathbb{R}` → `ℝ` etc.; unmapped letters and the other alphabets (`\mathcal{N}`) keep their plain form. */
function readBlackboard(src: string, pos: number, name: string): { out: string; next: number } | null {
  const arg = readArg(src, pos);
  if (arg === null) return null;
  let out = "";
  for (const ch of arg.raw) out += (name === "mathbb" ? BLACKBOARD[ch] : undefined) ?? ch;
  return { out, next: arg.next };
}

// ── Core scanner ─────────────────────────────────────────────────────────────

/** Emit a super/subscript from the argument at `pos`, or the raw `marker+source` when unmappable (on the screen `x^(a + β)`). */
function readScript(src: string, pos: number, marker: "^" | "_", table: Record<string, string>, screen: boolean): { out: string; next: number } {
  const arg = readArg(src, pos);
  if (arg === null) return { out: marker, next: pos }; // trailing `^`/`_` with no argument → literal
  const converted = latexToUnicode(arg.raw);
  const scripted = toScript(screen ? converted.replace(/\s+/gu, "") : converted, table);
  if (scripted !== null) return { out: scripted, next: arg.next };
  return { out: `${marker}${screen ? paren(latexToUnicode(arg.raw, true).trim(), true) : arg.text}`, next: arg.next };
}

/** `\bar{x}` → `x̄`; over more than one letter `bar(x + y)`. */
function readAccent(src: string, pos: number, name: string, screen: boolean): { out: string; next: number } | null {
  const arg = readArg(src, pos);
  if (arg === null) return null;
  const inner = latexToUnicode(arg.raw, screen).trim();
  const out = /^\p{L}$/u.test(inner) ? (inner + (ACCENTS.get(name) ?? "")).normalize("NFC") : `${name}(${inner})`;
  return { out, next: arg.next };
}

/**
 * Convert a LaTeX-subset math string to unicode. Left-to-right scan; recognized tokens are replaced,
 * everything else is passed through verbatim so unknown input degrades to raw source. With `screen` the
 * signs between two sides get a space on each side, as a formula is set. Pure, total, never throws.
 */
export function latexToUnicode(src: string, screen = false): string {
  let out = "";
  /** The last characters of `out`. Asking the long string itself for its end after every sign is slow. */
  let tail = "";
  const put = (piece: string): void => {
    out += piece;
    tail = (tail + piece).slice(-8);
  };
  let i = 0;
  const n = src.length;
  /**
   * The last fraction, root, sum or function name, while it still stands at the end of `out`. What comes next would be
   * read as part of it (`1/2x`, `√xy`, `log a/b`), so it gets a dot, a space or brackets.
   */
  let last: { readonly kind: "piece" | "sum" | "function"; readonly start: number; end: number } | undefined;
  const atEnd = (): typeof last => (last !== undefined && last.end === out.length ? last : undefined);
  const endsLikeOperand = (): boolean => /(?:[\p{L}\p{N}\p{M})\]!%′°∞∇∗⁺⁻]|[\p{L}\p{N}\p{M})][|‖]) ?$/u.test(tail);
  /** Adds one sign or name, with the spaces it has on a screen. */
  const add = (piece: string): void => {
    if (!screen) { put(piece); return; }
    if (RELATIONS.has(piece) || (BINARY_SIGNS.has(piece) && endsLikeOperand())) {
      put(`${tail === "" || tail.endsWith(" ") ? "" : " "}${piece} `);
      return;
    }
    const before = atEnd();
    if (piece === " ") {
      if (/(?: |∂[²³ⁿ]?)$/u.test(tail)) return;
      put(piece);
      if (before !== undefined) before.end = out.length;
      return;
    }
    if (before?.kind === "piece" && piece === "!") { addScript(piece); return; }
    if (before !== undefined && /^[\p{L}\p{N}(√∑∏∫]/u.test(piece)) {
      const space = tail.endsWith(" ") ? "" : " ";
      if (before.kind === "piece") put(`${space}· `);
      else if (before.kind === "sum" || !piece.startsWith("(")) put(space);
    }
    const start = out.length;
    // A plain star would be read as Markdown's.
    put(piece === "*" ? "∗" : piece);
    if (/^[∑∏∫∮]$/u.test(piece)) last = { kind: "sum", start, end: out.length };
  };
  /** Adds a small sign. Behind a sum or a function it belongs to its name, behind a fraction or a root to the whole of it. */
  const addScript = (piece: string): void => {
    const before = screen ? atEnd() : undefined;
    if (before?.kind === "piece") {
      out = `${out.slice(0, before.start)}(${out.slice(before.start)})`;
      tail = out.slice(-8);
    }
    put(piece);
    if (before !== undefined && before.kind !== "piece") before.end = out.length;
  };
  /** Adds a fraction or a root. */
  const addPiece = (piece: string, fraction: boolean): void => {
    if (!screen) { put(piece); return; }
    const before = atEnd();
    if (before?.kind === "function") {
      put(`${tail.endsWith(" ") ? "" : " "}${fraction ? `(${piece})` : piece}`);
      return;
    }
    // Behind a division a fraction needs its brackets: `a/(b/c)`.
    if (fraction && /[÷/] ?$/u.test(tail)) piece = `(${piece})`;
    if (before !== undefined) add(before.kind === "piece" ? "·" : " ");
    // `1\frac{1}{2}` is one and a half.
    else if (fraction && /[\p{L}\p{N})]$/u.test(tail)) put(/\d$/u.test(tail) && /^\d+\/\d+$/u.test(piece) ? " " : " · ");
    const start = out.length;
    put(piece);
    // `d/dx` waits for its function as a sum does.
    last = { kind: /^[d∂][²³ⁿ]?\//u.test(piece) ? "sum" : "piece", start, end: out.length };
  };
  while (i < n) {
    const ch = src[i]!;

    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) { put("\\"); i += 1; continue; }
      // Escaped literal or control symbol (backslash + non-letter).
      if (!/[a-zA-Z]/.test(next)) {
        if (next === "\\") { add(" "); i += 2; continue; } // TeX line break → space (block renders per line)
        if ("$%#&_{}".includes(next)) { put(next); i += 2; continue; }
        if (next === "|") { put("‖"); i += 2; continue; }
        const spaced = SPACING[next];
        if (spaced !== undefined) { put(spaced); i += 2; continue; }
        put(next); i += 2; continue;
      }
      // Named command.
      const name = /^[a-zA-Z]+/.exec(src.slice(i + 1))![0];
      const afterName = i + 1 + name.length;

      if (name === "frac" || name === "dfrac" || name === "tfrac" || name === "cfrac") {
        const f = readFraction(src, skipSpace(src, afterName), screen);
        if (f !== null) { addPiece(f.out, true); i = f.next; continue; }
      } else if (name === "sqrt") {
        const r = readRoot(src, skipSpace(src, afterName), screen);
        if (r !== null) { addPiece(r.out, false); i = r.next; continue; }
      } else if (name === "mathbb" || name === "mathcal" || name === "mathfrak") {
        const b = readBlackboard(src, skipSpace(src, afterName), name);
        if (b !== null) { add(b.out); i = b.next; continue; }
      } else if (UNWRAP_COMMANDS.has(name)) {
        // `\operatorname*{argmax}`: the star only moves its limits.
        const arg = readArg(src, skipSpace(src, src[afterName] === "*" ? afterName + 1 : afterName));
        if (arg !== null) { add(latexToUnicode(arg.raw, screen && !WORD_COMMANDS.has(name))); i = arg.next; continue; }
      } else if (name === "left" || name === "right") {
        // Sizing hints only — drop the command, keep the delimiter that follows (`.` stands for none).
        i = src[afterName] === "." ? afterName + 1 : afterName; continue;
      } else if (name === "binom" || name === "dbinom" || name === "tbinom" || name === "pmod" || name === "bmod") {
        const a = name === "bmod" ? null : readArg(src, skipSpace(src, afterName));
        const b = a === null || name === "pmod" ? null : readArg(src, skipSpace(src, a.next));
        const part = (arg: ArgRead): string => latexToUnicode(arg.raw, screen).trim();
        if (a !== null && b !== null) { add(`C(${part(a)}, ${part(b)})`); i = b.next; continue; }
        if (a !== null && name === "pmod") { add(`${tail.endsWith(" ") ? "" : " "}(mod ${part(a)})`); i = a.next; continue; }
        if (name === "bmod") { add(`${tail.endsWith(" ") ? "" : " "}mod`); i = afterName; continue; }
      } else if (name === "underbrace" || name === "overbrace") {
        const arg = readArg(src, skipSpace(src, afterName));
        const label = arg !== null && /[_^]/u.test(src[arg.next] ?? "") ? readArg(src, arg.next + 1) : null;
        if (arg !== null) {
          add(`${latexToUnicode(arg.raw, screen).trim()}${label === null ? "" : ` (${latexToUnicode(label.raw, screen).trim()})`}`);
          i = (label ?? arg).next; continue;
        }
      } else if (name === "tag") {
        const arg = readArg(src, skipSpace(src, afterName));
        if (arg !== null) { put(`${tail.endsWith(" ") ? "" : " "}(${latexToUnicode(arg.raw).trim()})`); i = arg.next; continue; }
      } else if (name === "color" || name === "textcolor") {
        const colour = readArg(src, skipSpace(src, afterName));
        if (colour !== null) { i = colour.next; continue; }
      } else if (name === "not") {
        const arg = readArg(src, skipSpace(src, afterName));
        const sign = arg === null ? undefined : NEGATED.get(latexToUnicode(arg.raw).trim());
        if (arg !== null && sign !== undefined) { put(`${tail === "" || tail.endsWith(" ") ? "" : " "}${sign} `); i = arg.next; continue; }
      } else if (name === "xrightarrow" || name === "xleftarrow") {
        const arg = readArg(src, skipSpace(src, afterName));
        if (arg !== null) {
          put(`${tail === "" || tail.endsWith(" ") ? "" : " "}${name === "xrightarrow" ? "→" : "←"}(${latexToUnicode(arg.raw, screen).trim()}) `);
          i = arg.next; continue;
        }
      } else if (name === "underset" || name === "overset" || name === "stackrel") {
        const mark = readArg(src, skipSpace(src, afterName));
        const base = mark === null ? null : readArg(src, skipSpace(src, mark.next));
        if (mark !== null && base !== null) {
          const start = out.length;
          const [sign, over] = [base, mark].map((part) => latexToUnicode(part.raw, screen).trim()) as [string, string];
          // `\overset{?}{=}` is a sign with a word over it.
          if (RELATIONS.has(sign)) { put(`${tail === "" || tail.endsWith(" ") ? "" : " "}${sign}(${over}) `); i = base.next; continue; }
          add(`${sign}${name === "underset" ? "_" : "^"}${paren(over, screen)}`);
          if (screen) last = { kind: "sum", start, end: out.length };
          i = base.next; continue;
        }
      } else if (name === "ce") {
        // A chemical formula: the number behind an element is a small one.
        const arg = readArg(src, skipSpace(src, afterName));
        if (arg !== null) {
          add(arg.raw.replace(/(?<=[\p{L})\]])\d+/gu, (digits) => toScript(digits, SUBSCRIPT) ?? digits)
            .replace(/\^\{?(\d*[+-])\}?/gu, (whole, charge: string) => toScript(charge, SUPERSCRIPT) ?? whole).replaceAll("->", "→"));
          i = arg.next; continue;
        }
      } else if (LAYOUT_COMMANDS.has(name)) {
        i = afterName; continue;
      } else if (ACCENTS.has(name)) {
        const a = readAccent(src, skipSpace(src, afterName), name, screen);
        if (a !== null) { add(a.out); i = a.next; continue; }
      } else if (FUNCTIONS.has(name) || LIMITS.has(name)) {
        // `2\log n` and `|a|\cos\theta`: the name stands apart from what is before it.
        if (atEnd() === undefined && /[\p{L}\p{N})\]]\|?$/u.test(tail)) add(" ");
        const start = out.length;
        add(name);
        if (screen) last = { kind: LIMITS.has(name) ? "sum" : "function", start, end: out.length };
        else if (/[\\{]/u.test(src[afterName] ?? "")) put(" ");
        i = afterName; continue;
      } else if (SPACING[name] !== undefined) {
        put(SPACING[name]!); i = afterName; continue;
      } else if (SYMBOLS[name] !== undefined) {
        add(SYMBOLS[name]!); i = PREFIX_SIGNS.has(name) ? skipSpace(src, afterName) : afterName; continue;
      }
      // Unknown command → emit its raw source with its arguments (degrade), do not drop it.
      let end = afterName;
      while (src[end] === "{") end = readArg(src, end)?.next ?? n;
      put(src.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "^") { const s = readScript(src, i + 1, "^", SUPERSCRIPT, screen); addScript(s.out); i = s.next; continue; }
    if (ch === "_") { const s = readScript(src, i + 1, "_", SUBSCRIPT, screen); addScript(s.out); i = s.next; continue; }
    if (ch === "{" || ch === "}") { i += 1; continue; } // bare grouping braces are invisible in output

    add(screen && ch === "~" ? " " : ch);
    i += 1;
  }
  return out;
}

/** A matrix or a case list on one line: `[1  2; 3  4]`, `{ 0, x < 0; 1, x ≥ 0 }`. */
const GRID_RE = /\\begin\{((?:[pbvBV]|small)?matrix|array|cases)\}(?:\{[clr| ]*\})?([\s\S]*?)\\end\{\1\}/gu;
const ROW_BREAK_RE = /\\\\(?:\[[^\]]*\])?/u;
const CELL_BREAK_RE = /(?<!\\)&/u;
/** A formula longer than this keeps its environments as they are; none that a person reads is. */
const MAX_GRID_SOURCE = 8_000;

function gridText(source: string): string {
  if (source.length > MAX_GRID_SOURCE) return source;
  const flat = source.replace(/\\substack\{([^{}]*)\}/gu, (_whole, rows: string) => `{${rows.split(ROW_BREAK_RE).join(", ")}}`);
  if (!flat.includes("\\end{")) return flat;
  return flat.replace(GRID_RE, (_whole, kind: string, body: string) => {
    const rows = body.split(ROW_BREAK_RE).filter((row) => row.trim().length > 0)
      .map((row) => row.split(CELL_BREAK_RE).map((cell) => cell.trim()).join(kind === "cases" ? ", " : "\\quad\\quad "));
    const [open, close] = kind === "cases" ? ["\\{ ", " \\}"] : /^v/iu.test(kind) ? ["|", "|"] : kind === "pmatrix" ? ["(", ")"] : ["[", "]"];
    return `${open}${rows.join("; ")}${close}`;
  });
}

/**
 * The lines of one formula as a person reads them; TeX breaks a line only at `\\`. Null when it holds a command that is not
 * known: half of a formula would say something else than the whole, so it then stays as it was written.
 */
function formulaLines(source: string): string[] | null {
  const lines = gridText(source).replace(/\\(?:begin|end)\{[^{}]*\}/gu, " ").split(ROW_BREAK_RE)
    .map((line) => latexToUnicode(line.replace(/(?<!\\)&/gu, "").replace(/\s+/gu, " "), true).trim())
    .filter((line) => line.length > 0);
  if (lines.some((line) => line.includes("\\"))) return null;
  return lines.length > 0 ? lines : [""];
}

/** A formula in one line of plain signs: `\frac{2+4}{3}=2` → `(2 + 4) / 3 = 2`. */
export function formulaText(source: string): string {
  return formulaLines(source)?.join("; ") ?? source;
}

/** Skip inline spaces so `\frac {a}{b}` reads its argument (TeX ignores space before an argument). */
function skipSpace(src: string, pos: number): number {
  let p = pos;
  while (p < src.length && src[p] === " ") p += 1;
  return p;
}

// ── Inline math splitting (currency-safe, pandoc rule) ───────────────────────

export type MathSegmentKind = "text" | "math";
export interface MathSegment {
  readonly kind: MathSegmentKind;
  /** For `text`: the literal prose (with `\$` unescaped to `$`). For `math`: the converted unicode. */
  readonly value: string;
}

const isSpace = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);

/**
 * Whether a pair of escaped brackets holds a formula. `\(optional\)`, `\[1\]` and the pattern `\[[0-9]+\]` are text; a
 * formula in `\[ … \]` that stands inside a line has a command or an equals sign.
 */
function isBracketFormula(open: string, inner: string): boolean {
  if (inner.trim().length === 0) return false;
  const words = /^\p{L}[\p{L} ,.-]*$/u.test(inner.trim()) && /\p{L}{3}/u.test(inner);
  return open === "(" ? !words : /\\[a-zA-Z]|=/u.test(inner);
}

/** What only a command holds between `\(` and `\)`: a quoted word, a variable, or options as in `-name x -o -type f`. */
function holdsCommand(inner: string): boolean {
  return /["$]/u.test(inner) || (/(?:^|\s)--?[A-Za-z]{2,}(?=\s|$)|\s-[ao]\s/u.test(inner) && !/[\\^_=]/u.test(inner));
}

/** Whether brackets with a backslash stand in a command or a path (`s/\(a\)/b/`, `"\(foo\)"`), judged by what is around them. */
function insideCommand(before: string, after: string): boolean {
  if (/[*_]/u.test(before) && after.startsWith(before)) return false;
  // Text in a script without spaces stands right beside a formula; only Latin letters, digits and signs speak for a command.
  if (/[^\x00-\x7f]/u.test(before)) before = " ";
  return /[^\s([{*_\-|>]$/u.test(before) || (/^[\\/+*{"']/u.test(after) && !after.startsWith("**"));
}

/**
 * Split one prose line into text + inline-math (`$…$`, `\(…\)`, `\[…\]`) segments. Inline code stays as it is. A `$` opens math only when the next
 * character is non-space and not another `$` (that's display math); it closes only when the previous
 * character is non-space and the following character is not a digit — the pandoc rule that keeps
 * `$20,000 and $30,000` and other currency literal. `\$` is always a literal dollar. Never throws.
 */
export function splitInlineMath(line: string): MathSegment[] {
  return scanInlineMath(line).map(({ kind, value }) => ({ kind, value }));
}

/** A {@link MathSegment} plus the exact source slice it came from (`$…$` delimiters and `\$` escapes kept). */
export interface MathSourceSegment extends MathSegment {
  readonly source: string;
}

/** {@link splitInlineMath} that also keeps each segment's source, so a caller can re-emit it verbatim. */
export function scanInlineMath(line: string): MathSourceSegment[] {
  const segments: MathSourceSegment[] = [];
  let text = "";
  let start = 0;
  const flush = (end: number): void => {
    if (text.length > 0) { segments.push({ kind: "text", value: text, source: line.slice(start, end) }); text = ""; }
  };
  let i = 0;
  const n = line.length;
  /** The last place each closing mark was looked for and not found: it is not looked for again. */
  const missing = new Set<string>();
  const closing = (mark: string, from: number): number => {
    if (missing.has(mark)) return -1;
    const at = line.indexOf(mark, from);
    if (at === -1) missing.add(mark);
    return at;
  };
  /** `at`: where `source` begins in the line. */
  const addFormula = (inner: string, source: string, at: number): void => {
    const lines = formulaLines(inner);
    if (lines === null) { text += source; return; }
    flush(at);
    segments.push({ kind: "math", value: lines.join("; "), source });
    start = at + source.length;
  };
  while (i < n) {
    const ch = line[i]!;
    if (ch === "`") {
      const run = /^`+/u.exec(line.slice(i, i + 64))![0];
      const end = closing(run, i + run.length);
      const next = end === -1 ? i + run.length : end + run.length;
      text += line.slice(i, next);
      i = next;
      continue;
    }
    if (ch === "\\" && (line[i + 1] === "(" || line[i + 1] === "[")) {
      const open = line[i + 1]!;
      const end = closing(open === "(" ? "\\)" : "\\]", i + 2);
      if (end !== -1) {
        const inner = line.slice(i + 2, end);
        const source = line.slice(i, end + 2);
        const after = line.slice(end + 2, end + 5);
        const command = insideCommand(line.slice(Math.max(0, i - 1), i), after) || after.trimStart().startsWith("\\*") || holdsCommand(inner);
        if (!command && isBracketFormula(open, inner)) addFormula(inner, source, i);
        else text += source;
        i = end + 2;
        continue;
      }
    }
    if (ch === "\\" && line[i + 1] === "$") { text += "$"; i += 2; continue; }
    if (ch === "$") {
      const next = line[i + 1];
      // `US$100` opens nothing, nor does the end of a pattern (`[0-9]+$`).
      if (next !== undefined && next !== "$" && !isSpace(next) && !/[A-Za-z0-9+*\])}\\/]$/u.test(line.slice(Math.max(0, i - 1), i))) {
        // The next `$` closes it or nothing does; escaped chars inside the math body are skipped. A code mark ends the search.
        let j = i + 1;
        while (j < n && line[j] !== "$" && line[j] !== "`") j += line[j] === "\\" ? 2 : 1;
        // What stands right behind it can be the next price or variable (`$SRC/$DST`), but not an ending, as in `$n$th`.
        const opensNext = /^[A-Za-z0-9_{]/u.test(line.slice(j + 1, j + 2)) && !/^(?:th|st|nd|rd|s)(?![A-Za-z0-9_])/u.test(line.slice(j + 1, j + 4));
        if (j < n && line[j] === "$" && !isSpace(line[j - 1]) && !opensNext) {
          addFormula(line.slice(i + 1, j), line.slice(i, j + 1), i);
          i = j + 1;
          continue;
        }
      }
      text += "$"; i += 1; continue; // not a valid opener → literal dollar
    }
    text += ch;
    i += 1;
  }
  flush(n);
  return segments.length > 1 && tearsEmphasis(segments) ? [{ kind: "text", value: segments.map((segment) => segment.value).join(""), source: line }] : segments;
}

/** Whether a formula stands inside emphasis, as in `**\(5\)**`: read apart, the parts around it would show their stars. */
function tearsEmphasis(segments: readonly MathSegment[]): boolean {
  const stars = (text: string): number => (text.replace(INLINE_MARKS, "").match(/\*/gu) ?? []).length;
  const apart = segments.reduce((sum, segment) => sum + (segment.kind === "text" ? stars(segment.value) : 0), 0);
  return apart > 0 && stars(segments.map((segment) => segment.value).join("")) < apart;
}

/** True when a line could contain math worth splitting (fast reject for the common case without `$`, `\(` or `\[`). */
export function hasInlineMath(line: string): boolean {
  return line.includes("$") || line.includes("\\(") || line.includes("\\[");
}

/** A line with its formulas in plain signs and everything else as written. */
export function withPlainFormulas(line: string): string {
  return hasInlineMath(line) ? splitInlineMath(line).map((segment) => segment.value).join("") : line;
}

// ── Display math block parsing (`$$ … $$`, `\[ … \]`) ─────────────────────────

export interface BlockMath {
  /** Converted unicode, one entry per line of the formula. */
  readonly body: readonly string[];
  /** Index just past the block (where the block loop resumes). */
  readonly next: number;
}

/**
 * Parse a display-math block starting at `lines[start]`: either a single line `$$ E = mc^2 $$` or an
 * opening `$$` (optionally with trailing content) closed by a later line ending in `$$`. Returns the
 * per-line converted body + resume index, or `null` when it isn't a standalone block (no closer, empty
 * body, or trailing text after a same-line `$$`) so the caller degrades to normal prose. `\[ … \]` is read the
 * same way; one that is still arriving is shown as far as it goes, so its source never stands on the screen.
 * Never throws.
 */
export function parseBlockMathAt(lines: readonly string[], start: number): BlockMath | null {
  const first = (lines[start] ?? "").trim();
  if (first.startsWith("\\[")) return parseBracketBlockAt(lines, start);
  if (!first.startsWith("$$")) return null;
  const afterOpen = first.slice(2);

  // Same-line block: `$$ … $$` with nothing after the closer.
  const sameClose = afterOpen.indexOf("$$");
  if (sameClose !== -1) {
    if (afterOpen.slice(sameClose + 2).trim().length > 0) return null; // trailing text → not a pure block
    const inner = afterOpen.slice(0, sameClose).trim();
    if (inner.length === 0) return null;
    const body = formulaLines(inner);
    return body === null ? null : { body, next: start + 1 };
  }

  // Multi-line block: scan for a line whose trimmed form ends with `$$`.
  for (let j = start + 1; j < lines.length; j += 1) {
    const line = (lines[j] ?? "").trim();
    if (!line.endsWith("$$")) continue;
    const body = formulaLines([afterOpen, ...lines.slice(start + 1, j), line.slice(0, -2)].join("\n"));
    return body === null ? null : { body, next: j + 1 };
  }
  return null; // unterminated → not a block
}

/** `\[ … \]` on lines of its own, with at most a point or comma behind it. A blank line ends it: TeX allows none inside. */
function parseBracketBlockAt(lines: readonly string[], start: number): BlockMath | null {
  const parts: string[] = [];
  for (let j = start; j < lines.length; j += 1) {
    const line = (lines[j] ?? "").trim();
    const part = j === start ? line.slice(2) : line;
    if (part.length === 0 && j !== start && j < lines.length - 1) return null;
    const close = part.indexOf("\\]");
    if (close === -1) { parts.push(part); continue; }
    const behind = part.slice(close + 2).trim();
    const source = [...parts, part.slice(0, close)].join("\n");
    // `\[1\] a source` and `\[x = 1\] holds` are prose with brackets or a formula in it.
    if (!/^[.,;:]?$/u.test(behind) || (j === start && !isBracketFormula("[", source))) return null;
    const body = formulaLines(source);
    return body === null ? null : { body: [...body.slice(0, -1), `${body.at(-1) ?? ""}${behind}`], next: j + 1 };
  }
  // Still arriving: a command whose name is not complete yet is left out.
  const source = parts.join("\n").replace(/\\[a-zA-Z]*$/u, "");
  if (parts.length === 0 || (parts[0] !== "" && !isBracketFormula("[", parts.join("\n")))) return null;
  const body = formulaLines(source);
  return body === null ? null : { body, next: lines.length };
}
