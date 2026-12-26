/**
 * Omega Chat Experience — Phase X1a: a pure, dependency-free markdown → ANSI terminal renderer.
 *
 * Design constraints (02-ux-spec §3, 03-backend-architecture §2):
 *  - PURE: `(text, opts) => string`, no IO — so it is snapshot-testable and the non-TTY/`--json`
 *    path simply does not call it.
 *  - DEPENDENCY-FREE: hand-rolled ANSI, so output is byte-stable for snapshots and carries no
 *    dependency risk.
 *  - FAITHFUL: presentation only — the model's bytes are never altered, reordered, or summarized;
 *    unparseable input falls back to plain text and never throws.
 *  - DEGRADES: a `plain` theme (selected by `color: false` / NO_COLOR / non-TTY) returns clean text
 *    with no escape codes — the test + pipe path.
 *
 * Scope: inline (bold/italic/inline-code/links), block (headings, bullet + ordered lists,
 * blockquotes, horizontal rules), and fenced code blocks with lightweight syntax highlighting for
 * the common languages. This is intentionally a small, legible subset — not a CommonMark engine.
 */
import { linkCheck, placeFinder, replaceEach } from "./forward-match.js";
import { lineColours } from "./chat/line-colours.js";
import { BOLD_OPEN } from "./chat/tui/inline-marks.js";
import { parseTableAt, renderTableLines, visibleInlineText, osc8Link } from "./chat/tui/markdown-format.js";
import { fileOfAddress, withFiles, type FindFile } from "./chat/tui/answer-files.js";
import { parseBlockMathAt, withPlainFormulas } from "./chat/tui/math-format.js";

/** ANSI SGR codes used by the default theme. The `plain` theme maps all of these to "". */
const SGR = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  get dim() { return lineColours().line.muted; }, // quotes and the cost line are read: a grey, not the faint attribute
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  // foreground colors
  get cyan() { return lineColours().answer.cyan; },
  get brightCyan() { return lineColours().answer.brightCyan; },
  get green() { return lineColours().answer.green; },
  get yellow() { return lineColours().answer.yellow; },
  get magenta() { return lineColours().answer.magenta; },
  get gray() { return lineColours().line.dim; }, // "bright black" is the background itself in several schemes
  white: "\x1b[37m"
} as const;

export interface RenderOptions {
  /** When false (NO_COLOR / non-TTY), emit clean plain text with no escape codes. Default true. */
  readonly color?: boolean;
  /** Terminal width for rule/wrap decisions. Default 80. */
  readonly width?: number;
  /** A person reads this in a chat: tables stand in columns and formulas in plain signs, as in the full screen. */
  readonly laidOut?: boolean;
  /** Looks up the files that the text names: they open with a click (answer-files.ts). */
  readonly files?: FindFile | undefined;
}

/** Resolve color from explicit option → NO_COLOR env → default on. */
function colorEnabled(opts: RenderOptions | undefined): boolean {
  if (opts?.color !== undefined) {
    return opts.color;
  }
  if (typeof process !== "undefined" && process.env && process.env.NO_COLOR !== undefined) {
    return false;
  }
  return true;
}

/** A wrap(code) that returns the escaped string when color is on, else the bare text. */
function paint(on: boolean, code: string, text: string): string {
  return on ? `${code}${text}${SGR.reset}` : text;
}

// ── Inline rendering ─────────────────────────────────────────────────────────────────────────
// Order matters: code spans are extracted FIRST (and shielded) so their contents are not treated
// as bold/italic/link markup; then links, then bold, then italic.

const LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;
/** The name of a file can have blanks. */
const LINK_OF_ANY_NAME = /\[([^\]]+)\]\(([^)\n]+)\)/g;
const BOLD = new RegExp(String.raw`(${BOLD_OPEN}|__)(?=\S)(.+?)(?<=\S)\1`, "g");

/** Whether the bold marker at a place has a closing one on its line. */
function boldCheck(text: string): (start: number) => boolean {
  const stars = placeFinder(text, /(?<=\S)\*\*/g);
  const underscores = placeFinder(text, /(?<=\S)__/g);
  const lineEnd = placeFinder(text, /[\n\r\u2028\u2029]/g);
  return (start) => (text[start] === "*" ? stars : underscores)(start + 3) < lineEnd(start + 2);
}

// Underscores of a name: inside a word (`my_file.py`, `MAX_RETRY_COUNT`), or around one (`__init__`).
const NAME_UNDERSCORES = /(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])|(?<![\p{L}\p{N}_])__[a-z][a-z0-9]*(?:_[a-z0-9]+)*__(?!_)/gu;

/** Render inline markdown within a single line of text (no block constructs). */
export function renderInline(text: string, color: boolean, files?: FindFile): string {
  // 1. Shield inline code spans `like this` with a placeholder, render them last.
  const codeSpans: string[] = [];
  const aside = (drawn: string): string => `\u0000CODE${codeSpans.push(drawn) - 1}\u0000`;
  // No link without colours: such a text has no escape codes at all.
  const linked = (name: string, href: string | undefined): string => (color && href !== undefined ? osc8Link(name, href) : name);
  let shielded = text.replace(/`([^`]+)`/g, (_m, code: string) =>
    aside(paint(color, SGR.brightCyan, linked(code, files?.(code)?.href))));
  // A link to a file on this computer: the name of the file, not the label. It stands aside, so that no "_" in it is a marker.
  if (shielded.includes("](")) {
    shielded = replaceEach(shielded, LINK_OF_ANY_NAME, /\[/g, (line: string) => linkCheck(line, /\)/g), (whole, _label, address) => {
      const name = fileOfAddress(address!);
      if (name === undefined) return whole;
      const found = files?.(name);
      const href = color ? found?.href : undefined;
      return aside(paint(color && found !== undefined, SGR.underline, linked(found !== undefined && href === undefined ? found.full : name, href)));
    });
  }
  if (files !== undefined && color) {
    shielded = withFiles(shielded, files).map((part) =>
      part.href === undefined ? part.text : aside(paint(color, SGR.underline, linked(part.text, part.href)))).join("");
  }

  // They are no markers, so they stand aside until the markers are read.
  if (shielded.includes("_")) shielded = shielded.replace(NAME_UNDERSCORES, (name) => name.replaceAll("_", "\u0001"));

  // 2. Links: [label](url) → "label (url)" with the label emphasized + url dimmed.
  if (shielded.includes("](")) {
    const linkAt = (line: string) => linkCheck(line, /[)\s]/g);
    shielded = replaceEach(shielded, LINK, /\[/g, linkAt, (_m, label, url) => {
      return `${paint(color, SGR.underline, label)} ${paint(color, SGR.gray, `(${url})`)}`;
    });
  }

  // 3. Bold: **x** or __x__.
  if (shielded.includes("**") || shielded.includes("__")) {
    shielded = replaceEach(shielded, BOLD, /\*\*|__/g, boldCheck, (_m, _d, inner) =>
      paint(color, SGR.bold, inner)
    );
  }

  // 4. Italic: *x* or _x_ (single marker; avoid matching the bold we already consumed).
  shielded = shielded.replace(/(^|[^*A-Za-z0-9)\]])\*(?=[^\s.])([^*]+?)(?<=\S)\*(?![*A-Za-z0-9])/g, (_m, pre: string, inner: string) =>
    `${pre}${paint(color, SGR.italic, inner)}`
  );
  shielded = shielded.replace(/(^|[^_])_(?=\S)([^_]+?)(?<=\S)_(?!_)/g, (_m, pre: string, inner: string) =>
    `${pre}${paint(color, SGR.italic, inner)}`
  );

  // 5. Restore the underscores of names, then the shielded code spans.
  shielded = shielded.replaceAll("\u0001", "_");
  shielded = shielded.replace(/\u0000CODE(\d+)\u0000/g, (_m, n: string) => codeSpans[Number(n)] ?? "");
  return shielded;
}

// ── Fenced code block highlighting ───────────────────────────────────────────────────────────

const KEYWORDS: Record<string, readonly string[]> = {
  ts: ["const","let","var","function","return","if","else","for","while","class","interface","type","import","export","from","async","await","new","extends","implements","public","private","readonly","void","null","undefined","true","false","this"],
  js: ["const","let","var","function","return","if","else","for","while","class","import","export","from","async","await","new","this","null","undefined","true","false"],
  python: ["def","return","if","elif","else","for","while","class","import","from","as","with","try","except","finally","lambda","None","True","False","and","or","not","in","is","async","await","yield"],
  shell: ["if","then","else","fi","for","do","done","while","case","esac","function","echo","cd","export","local","return"],
  go: ["func","return","if","else","for","range","package","import","type","struct","interface","var","const","go","defer","chan","map","nil","true","false"],
  rust: ["fn","let","mut","return","if","else","for","while","match","struct","enum","impl","trait","pub","use","mod","async","await","move","ref","Self","true","false","None","Some"]
};
const LANG_ALIASES: Record<string, string> = {
  typescript: "ts", tsx: "ts", javascript: "js", jsx: "js", py: "python", bash: "shell", sh: "shell", zsh: "shell", json: "json", golang: "go", rs: "rust"
};

/** Highlight one line of code for a known language (keywords/strings/comments/numbers). */
function highlightCodeLine(line: string, lang: string, color: boolean): string {
  if (!color) {
    return line;
  }
  // Comments: whole-line precedence for // and #.
  const commentMatch = lang === "python" || lang === "shell" ? /(#.*)$/ : /(\/\/.*)$/;
  let rest = line;
  let trailingComment = "";
  const cm = rest.match(commentMatch);
  if (cm && cm.index !== undefined) {
    trailingComment = paint(true, SGR.gray, rest.slice(cm.index));
    rest = rest.slice(0, cm.index);
  }
  // Strings "..." or '...', numbers, and keywords when the language is known, in one pass: a second one would find the
  // numbers of the escape codes the first wrote. This is a lightweight highlighter, not a tokenizer.
  const kws = KEYWORDS[lang];
  const re = new RegExp(`("[^"]*"|'[^']*')|\\b(\\d+(?:\\.\\d+)?)\\b${kws ? `|\\b(?:${kws.join("|")})\\b` : ""}`, "g");
  rest = rest.replace(re, (m: string, quoted?: string, digits?: string) =>
    paint(true, quoted !== undefined ? SGR.green : digits !== undefined ? SGR.yellow : SGR.magenta, m));
  return rest + trailingComment;
}

/** Render a fenced code block (already split into lines, without the fences). */
function renderCodeBlock(lines: readonly string[], langRaw: string, color: boolean, width: number): string {
  const lang = LANG_ALIASES[langRaw.toLowerCase()] ?? langRaw.toLowerCase();
  const tag = langRaw ? langRaw : "code";
  const bar = paint(color, SGR.gray, "│ ");
  const header = paint(color, SGR.gray, `┌─ ${tag} ${"─".repeat(Math.max(0, Math.min(width, 60) - tag.length - 4))}`);
  const footer = paint(color, SGR.gray, `└${"─".repeat(Math.max(0, Math.min(width, 60) - 1))}`);
  const body = lines.map((l) => `${bar}${highlightCodeLine(l, lang, color)}`).join("\n");
  return `${header}\n${body}\n${footer}`;
}

// ── Block rendering ────────────────────────────────────────────────────────────────────────────

/**
 * Render a full markdown document to an ANSI string. Block-level: fenced code, ATX headings,
 * blockquotes, horizontal rules, unordered + ordered lists; everything else is a paragraph line
 * with inline rendering. Faithful: structure and content are preserved; only presentation is added.
 */
export function renderMarkdown(text: string, opts?: RenderOptions): string {
  const color = colorEnabled(opts);
  const width = opts?.width ?? 80;
  const laidOut = opts?.laidOut === true;
  const inline = (part: string): string => renderInline(laidOut ? withPlainFormulas(part) : part, color, opts?.files);
  try {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const out: string[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      // Fenced code block: ```lang ... ```
      const fence = line.match(/^\s*```(\S*)\s*$/);
      if (fence) {
        const lang = fence[1] ?? "";
        const body: string[] = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
          body.push(lines[i]!);
          i += 1;
        }
        i += 1; // skip closing fence (or run off the end — tolerant)
        out.push(renderCodeBlock(body, lang, color, width));
        continue;
      }
      const formula = laidOut ? parseBlockMathAt(lines, i) : null;
      if (formula !== null) {
        out.push(...formula.body.map((row) => (row.length > 0 ? `  ${paint(color, SGR.brightCyan, row)}` : "")));
        i = formula.next;
        continue;
      }
      const table = laidOut ? parseTableAt(lines, i) : null;
      if (table !== null) {
        // The chat prints an answer two cells in.
        for (const { segments } of renderTableLines(table, width - 2).lines) {
          out.push(segments.map(({ text: cell, kind }, column) => {
            const part = column === segments.length - 1 ? cell.trimEnd() : cell;
            if (kind === "border") return paint(color, SGR.gray, part);
            return kind === "header" ? paint(color, SGR.bold, visibleInlineText(part)) : renderInline(part, color);
          }).join(""));
        }
        i = table.next;
        continue;
      }
      // Horizontal rule.
      if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
        out.push(paint(color, SGR.gray, "─".repeat(Math.min(width, 60))));
        i += 1;
        continue;
      }
      // ATX heading.
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = heading[1]!.length;
        const content = inline(heading[2]!);
        out.push(level <= 2 ? paint(color, SGR.bold + SGR.brightCyan, content) : paint(color, SGR.bold, content));
        i += 1;
        continue;
      }
      // Blockquote.
      const quote = line.match(/^\s*>\s?(.*)$/);
      if (quote) {
        out.push(`${paint(color, SGR.gray, "▏")} ${paint(color, SGR.dim, inline(quote[1]!))}`);
        i += 1;
        continue;
      }
      // Unordered list.
      const ul = line.match(/^(\s*)[-*+]\s+(.*)$/);
      if (ul) {
        out.push(`${ul[1]}${paint(color, SGR.cyan, "•")} ${inline(ul[2]!)}`);
        i += 1;
        continue;
      }
      // Ordered list.
      const ol = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
      if (ol) {
        out.push(`${ol[1]}${paint(color, SGR.cyan, `${ol[2]}.`)} ${inline(ol[3]!)}`);
        i += 1;
        continue;
      }
      // Plain paragraph line (blank lines preserved).
      out.push(line.length > 0 ? inline(line) : "");
      i += 1;
    }
    return out.join("\n");
  } catch {
    // Faithful fallback: never throw — return the original text unrendered.
    return text;
  }
}

/** Render an assistant reply for the human transcript (the canonical entry point). */
export function renderAssistant(content: string, opts?: RenderOptions): string {
  return renderMarkdown(content, opts);
}

// ── Cards (pure string builders; 02-ux-spec §3.3) ──────────────────────────────────────────────

/** A compact cost card: `· N tok in · M out · ~$X · session ~$Y`. */
export function renderCostCard(
  usage: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number } | undefined,
  opts?: { readonly color?: boolean; readonly turnCostUsd?: number; readonly sessionCostUsd?: number }
): string {
  const color = opts?.color ?? colorEnabled(undefined);
  const inTok = usage?.inputTokens ?? 0;
  const outTok = usage?.outputTokens ?? 0;
  const parts = [`${inTok} tok in`, `${outTok} out`];
  if (opts?.turnCostUsd !== undefined) {
    parts.push(`~$${opts.turnCostUsd.toFixed(3)}`);
  }
  if (opts?.sessionCostUsd !== undefined) {
    parts.push(`session ~$${opts.sessionCostUsd.toFixed(2)}`);
  }
  return paint(color, SGR.dim, `· ${parts.join(" · ")}`);
}

/** A weave card: recall / learned / resume / recovery. Labeled, never silent (02-ux-spec §6). */
export function renderWeaveCard(
  kind: "recall" | "learned" | "resume" | "recovery",
  message: string,
  opts?: { readonly color?: boolean; readonly action?: string }
): string {
  const color = opts?.color ?? colorEnabled(undefined);
  const glyph = kind === "recall" ? "↺" : kind === "learned" ? "✎" : kind === "resume" ? "↺" : "↻";
  const tint = kind === "learned" ? SGR.green : kind === "recovery" ? SGR.yellow : SGR.cyan;
  const action = opts?.action ? ` ${paint(color, SGR.gray, `[${opts.action}]`)}` : "";
  return `${paint(color, tint, glyph)} ${message}${action}`;
}
