/**
 * Prose of a help text -> Markdown for the model's `doc`: paragraphs stay paragraphs, any paragraph that
 * has indented lines (lists, tables, examples) becomes a text fence so alignment survives.
 */
import { firstSentence } from "./command-model.mjs";

// "omega run — Run an agent spec once." or, for a package's own binary, "omega-model-provider-kit — Run ...".
const TITLE = /^(?:omega\s+\S+|omega-[a-z0-9-]+|agent-harness)\s+[—–]\s+(.*)$/;

function fenceText(lines) {
  const body = lines.join("\n").replace(/\s+$/, "");
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}text\n${body}\n${ticks}`;
}

export function dedentLines(lines) {
  const indents = lines.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(cut).replace(/\s+$/, ""));
}

/** { title, paragraphs: [markdown] } from prose lines. */
export function proseToMarkdown(proseLines) {
  let title = "";
  const lines = [];
  for (const line of proseLines) {
    const match = TITLE.exec(line.trim());
    if (match && !title) title = match[1].trim();
    else lines.push(line.replace(/\t/g, "  "));
  }
  const paragraphs = [];
  let block = [];
  const flush = () => {
    if (block.length === 0) return;
    const cleaned = dedentLines(block);
    const indented = cleaned.some((l) => /^\s+\S/.test(l));
    paragraphs.push(indented || cleaned.some((l) => l.length > 0 && /^[-*]\s/.test(l) === false && /\s{3,}\S/.test(l)) ? fenceText(cleaned) : cleaned.join(" ").replace(/\s+/g, " ").trim());
    block = [];
  };
  for (const line of lines) {
    if (line.trim() === "") flush();
    else block.push(line);
  }
  flush();
  return { title, paragraphs: paragraphs.filter(Boolean) };
}

export function summaryFor({ title, paragraphs, fallback }) {
  const plain = paragraphs.find((p) => !p.startsWith("```"));
  return firstSentence(title || plain || fallback || "");
}

/** Environment variables named in a help text, in first-seen order. */
export function envNames(text) {
  const seen = [];
  for (const match of String(text).matchAll(/\b(OMEGA_[A-Z0-9_]+|[A-Z][A-Z0-9]*_API_KEY|GOOGLE_APPLICATION_CREDENTIALS)\b/g)) {
    if (!seen.includes(match[1])) seen.push(match[1]);
  }
  return seen;
}
