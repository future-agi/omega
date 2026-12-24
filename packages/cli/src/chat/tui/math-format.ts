/**
 * Pure LaTeX-subset → unicode for chat math (W4-07). Turns the common TeX people actually type in
 * answers — inline `$…$` and display `$$…$$` — into readable unicode (Greek, operators, arrows,
 * super/subscripts, best-effort fractions/roots) so a terminal with no math engine still reads the
 * formula, while a terminal-safe fallback keeps everything honest.
 *
 * Two hard invariants, both tested:
 *   1. NEVER throws — any malformed/partial LaTeX returns a best-effort string, never an exception.
 *   2. NEVER mangles a non-math `$` — currency like `$20,000 and $30,000` stays literal. Inline math
 *      is admitted only under the conservative pandoc rule (opener followed by non-space, closer
 *      preceded by non-space and not followed by a digit), so `$` used as a dollar sign is left alone.
 * Unknown constructs (`\notacommand`, an unmappable super/subscript) degrade to their raw source —
 * the reader sees the LaTeX verbatim rather than a wrong glyph or a dropped token.
 *
 * String-only + Ink-free so it unit-tests without a renderer; the `Markdown` component turns the
 * output into `<Text>`.
 */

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
const UNWRAP_COMMANDS = new Set(["text", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "textbf", "textit", "operatorname", "mathnormal"]);

// ── Super/subscript maps ─────────────────────────────────────────────────────

const SUPERSCRIPT: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "n": "ⁿ", "i": "ⁱ",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ", e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ", j: "ʲ", k: "ᵏ", l: "ˡ",
  m: "ᵐ", o: "ᵒ", p: "ᵖ", r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ", v: "ᵛ", w: "ʷ", x: "ˣ", y: "ʸ", z: "ᶻ"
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

/** Wrap in parens only when the piece is more than one visible glyph — `1/2`, but `(a+b)/c`. */
function paren(s: string): string {
  return [...s].length > 1 ? `(${s})` : s;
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
function readFraction(src: string, pos: number): { out: string; next: number } | null {
  const num = readArg(src, pos);
  if (num === null) return null;
  const den = readArg(src, num.next);
  if (den === null) return null;
  const a = paren(latexToUnicode(num.raw));
  const b = paren(latexToUnicode(den.raw));
  return { out: `${a}/${b}`, next: den.next };
}

/** `\sqrt{x}` → `√x`; `\sqrt[3]{x}` → `∛x`; other indices → best-effort `ⁿ√`. */
function readRoot(src: string, pos: number): { out: string; next: number } | null {
  let p = pos;
  let index: string | undefined;
  if (src[p] === "[") {
    const close = src.indexOf("]", p);
    if (close !== -1) { index = src.slice(p + 1, close).trim(); p = close + 1; }
  }
  const rad = readArg(src, p);
  if (rad === null) return null;
  const body = paren(latexToUnicode(rad.raw));
  if (index === undefined) return { out: `√${body}`, next: rad.next };
  if (index === "2") return { out: `√${body}`, next: rad.next };
  if (index === "3") return { out: `∛${body}`, next: rad.next };
  if (index === "4") return { out: `∜${body}`, next: rad.next };
  const sup = toScript(index, SUPERSCRIPT);
  return { out: `${sup ?? index}√${body}`, next: rad.next };
}

/** `\mathbb{R}` → `ℝ` etc.; unmapped letters keep their plain form. */
function readBlackboard(src: string, pos: number): { out: string; next: number } | null {
  const arg = readArg(src, pos);
  if (arg === null) return null;
  let out = "";
  for (const ch of arg.raw) out += BLACKBOARD[ch] ?? ch;
  return { out, next: arg.next };
}

// ── Core scanner ─────────────────────────────────────────────────────────────

/** Emit a super/subscript from the argument at `pos`, or the raw `marker+source` when unmappable. */
function readScript(src: string, pos: number, marker: "^" | "_", table: Record<string, string>): { out: string; next: number } {
  const arg = readArg(src, pos);
  if (arg === null) return { out: marker, next: pos }; // trailing `^`/`_` with no argument → literal
  const converted = latexToUnicode(arg.raw);
  const scripted = toScript(converted, table);
  return { out: scripted ?? `${marker}${arg.text}`, next: arg.next };
}

/**
 * Convert a LaTeX-subset math string to unicode. Left-to-right scan; recognized tokens are replaced,
 * everything else is passed through verbatim so unknown input degrades to raw source. Pure, total,
 * never throws.
 */
export function latexToUnicode(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i]!;

    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) { out += "\\"; i += 1; continue; }
      // Escaped literal or control symbol (backslash + non-letter).
      if (!/[a-zA-Z]/.test(next)) {
        if (next === "\\") { out += " "; i += 2; continue; } // TeX line break → space (block renders per line)
        if ("$%#&_{}".includes(next)) { out += next; i += 2; continue; }
        const spaced = SPACING[next];
        if (spaced !== undefined) { out += spaced; i += 2; continue; }
        out += next; i += 2; continue;
      }
      // Named command.
      const name = /^[a-zA-Z]+/.exec(src.slice(i + 1))![0];
      const afterName = i + 1 + name.length;

      if (name === "frac" || name === "dfrac" || name === "tfrac") {
        const f = readFraction(src, skipSpace(src, afterName));
        if (f !== null) { out += f.out; i = f.next; continue; }
      } else if (name === "sqrt") {
        const r = readRoot(src, skipSpace(src, afterName));
        if (r !== null) { out += r.out; i = r.next; continue; }
      } else if (name === "mathbb" || name === "mathcal" || name === "mathfrak") {
        const b = readBlackboard(src, skipSpace(src, afterName));
        if (b !== null) { out += b.out; i = b.next; continue; }
      } else if (UNWRAP_COMMANDS.has(name)) {
        const arg = readArg(src, skipSpace(src, afterName));
        if (arg !== null) { out += latexToUnicode(arg.raw); i = arg.next; continue; }
      } else if (name === "left" || name === "right") {
        // Sizing hints only — drop the command, keep the delimiter that follows.
        i = afterName; continue;
      } else if (SPACING[name] !== undefined) {
        out += SPACING[name]; i = afterName; continue;
      } else if (SYMBOLS[name] !== undefined) {
        out += SYMBOLS[name]; i = afterName; continue;
      }
      // Unknown command → emit its raw source (degrade), do not drop it.
      out += `\\${name}`;
      i = afterName;
      continue;
    }

    if (ch === "^") { const s = readScript(src, i + 1, "^", SUPERSCRIPT); out += s.out; i = s.next; continue; }
    if (ch === "_") { const s = readScript(src, i + 1, "_", SUBSCRIPT); out += s.out; i = s.next; continue; }
    if (ch === "{" || ch === "}") { i += 1; continue; } // bare grouping braces are invisible in output

    out += ch;
    i += 1;
  }
  return out;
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
const isDigit = (c: string | undefined): boolean => c !== undefined && /\d/.test(c);

/**
 * Split one prose line into text + inline-math (`$…$`) segments. A `$` opens math only when the next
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
  while (i < n) {
    const ch = line[i]!;
    if (ch === "\\" && line[i + 1] === "$") { text += "$"; i += 2; continue; }
    if (ch === "$") {
      const next = line[i + 1];
      if (next !== undefined && next !== "$" && !isSpace(next)) {
        // Scan for a valid closer, skipping escaped chars inside the math body.
        let j = i + 1;
        let close = -1;
        while (j < n) {
          if (line[j] === "\\" && j + 1 < n) { j += 2; continue; }
          if (line[j] === "$" && !isSpace(line[j - 1]) && !isDigit(line[j + 1])) { close = j; break; }
          j += 1;
        }
        if (close !== -1) {
          flush(i);
          segments.push({ kind: "math", value: latexToUnicode(line.slice(i + 1, close)), source: line.slice(i, close + 1) });
          i = close + 1;
          start = i;
          continue;
        }
      }
      text += "$"; i += 1; continue; // not a valid opener → literal dollar
    }
    text += ch;
    i += 1;
  }
  flush(n);
  return segments;
}

/** True when a line could contain math worth splitting (fast reject for the common no-`$` case). */
export function hasInlineMath(line: string): boolean {
  return line.includes("$");
}

// ── Display math block parsing (`$$ … $$`) ───────────────────────────────────

export interface BlockMath {
  /** Converted unicode, one entry per source line of the display block. */
  readonly body: readonly string[];
  /** Index just past the block (where the block loop resumes). */
  readonly next: number;
}

/**
 * Parse a display-math block starting at `lines[start]`: either a single line `$$ E = mc^2 $$` or an
 * opening `$$` (optionally with trailing content) closed by a later line ending in `$$`. Returns the
 * per-line converted body + resume index, or `null` when it isn't a standalone block (no closer, empty
 * body, or trailing text after a same-line `$$`) so the caller degrades to normal prose. Never throws.
 */
export function parseBlockMathAt(lines: readonly string[], start: number): BlockMath | null {
  const first = (lines[start] ?? "").trim();
  if (!first.startsWith("$$")) return null;
  const afterOpen = first.slice(2);

  // Same-line block: `$$ … $$` with nothing after the closer.
  const sameClose = afterOpen.indexOf("$$");
  if (sameClose !== -1) {
    if (afterOpen.slice(sameClose + 2).trim().length > 0) return null; // trailing text → not a pure block
    const inner = afterOpen.slice(0, sameClose).trim();
    if (inner.length === 0) return null;
    return { body: [latexToUnicode(inner)], next: start + 1 };
  }

  // Multi-line block: scan for a line whose trimmed form ends with `$$`.
  const body: string[] = [];
  const lead = afterOpen.trim();
  if (lead.length > 0) body.push(latexToUnicode(lead));
  let j = start + 1;
  while (j < lines.length) {
    const t = (lines[j] ?? "").trim();
    if (t.endsWith("$$")) {
      const inner = t.slice(0, t.length - 2).trim();
      if (inner.length > 0) body.push(latexToUnicode(inner));
      return { body: body.length > 0 ? body : [""], next: j + 1 };
    }
    body.push(latexToUnicode(lines[j] ?? ""));
    j += 1;
  }
  return null; // unterminated → not a block
}
