/**
 * Help text -> CliCommand pieces. Pure functions over strings; the CLI is run elsewhere.
 *
 * What it understands, from the family usage text `omega <family> --help` prints (or its slice of
 * `help --all`):
 *   - usage lines  `omega <family> [subcommand...] <arg> [--flag value]`  (also `omega a2a card show ...`)
 *   - flag tables  `  --flag value     description` with indented continuation lines
 *   - prose        everything else, kept as the command's description
 * Anything that looks like a flag but could not be attached goes to `unparsed` and ends up in the
 * shard's diagnostics. Required flags are those outside brackets; the model has no field for that, so
 * the verbatim usage lines carry it.
 */
import { groupInner, splitFlagAlternatives, splitTop } from "./tokens.mjs";

const WORD = /^[a-z][a-z0-9-]*$/;
const FLAG = /^(--?[A-Za-z][A-Za-z0-9-]*)(?:=(.*))?$/;
const ENV = /\b(OMEGA_[A-Z0-9_]+|[A-Z][A-Z0-9]*_API_KEY|GOOGLE_APPLICATION_CREDENTIALS)\b/;

export function flagMentions(text) {
  return [...String(text).matchAll(/(?<![\w-])(--[A-Za-z][A-Za-z0-9-]*)/g)].map((m) => m[1]);
}

/** Parse the argument tokens of one usage line (after the command words). */
export function parseTokens(tokens, optional, out) {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const group = groupInner(token);
    if (group) {
      for (const part of splitFlagAlternatives(group.inner)) parseTokens(splitTop(part), optional || group.optional, out);
      if (group.repeat) markRepeat(out);
      continue;
    }
    if (token === "--" || /^(\.\.\.|…)$/.test(token)) continue; // "--" and a bare "..." mark more arguments, not one
    const alternation = token.split("|");
    if (alternation.length > 1 && alternation.every((part) => FLAG.test(part.split("=")[0]))) {
      const names = alternation.map((part) => part.split("=")[0]);
      addFlag(out, names[0], { aliases: names.slice(1), value: alternation[0].split("=")[1] });
      continue;
    }
    const flag = FLAG.exec(token.replace(/\|.*$/, (m) => (m.includes("--") ? "" : m)));
    if (flag && /^--?[A-Za-z]/.test(token)) {
      let value = flag[2];
      if (value === undefined && i + 1 < tokens.length && isValueToken(tokens[i + 1])) {
        value = tokens[i + 1];
        i += 1;
      }
      const piped = token.split("|").slice(1).filter((p) => p.startsWith("--"));
      // `--store a.json|--no-store`: the value token carries the alternative flag after a pipe.
      const tail = value !== undefined ? value.split("|").slice(1).filter((p) => /^--?[A-Za-z]/.test(p)) : [];
      if (tail.length > 0) value = value.split("|")[0];
      addFlag(out, flag[1], { value, aliases: piped });
      for (const alt of tail) addFlag(out, alt.split("=")[0], { value: alt.split("=")[1], aliases: [] });
      continue;
    }
    if (/^<.*>(…|\.\.\.)?$/.test(token)) {
      out.args.push({ name: token.replace(/(…|\.\.\.)$/, ""), optional, rest: /(…|\.\.\.)$/.test(token) });
      continue;
    }
    if (/^[A-Za-z0-9_.:\/@~-]+$/.test(token) && !WORD.test(token)) {
      out.args.push({ name: token, optional, rest: false, literal: true });
    }
  }
}

function isValueToken(token) {
  if (/^--?[A-Za-z]/.test(token) || token === "--") return false;
  // A separator between alternatives (`[--api-key | --reuse]`) is never a flag's value.
  if (/^[|,]+$/.test(token)) return false;
  if (groupInner(token)) return false;
  return true;
}

function markRepeat(out) {
  const last = out.flags[out.flags.length - 1];
  if (last) last.repeatable = true;
}

function addFlag(out, name, { value, aliases = [] }) {
  const existing = out.flags.find((flag) => flag.name === name);
  const clean = value === undefined ? undefined : value.replace(/(…|\.\.\.)$/, "");
  if (existing) {
    if (existing.value === undefined && clean !== undefined) existing.value = clean;
    for (const alias of aliases) if (!existing.aliases.includes(alias)) existing.aliases.push(alias);
    return;
  }
  out.flags.push({ name, aliases: [...aliases], ...(clean !== undefined ? { value: clean } : {}), repeatable: false });
}

/**
 * One `omega <family> ...` usage line -> { chain: [words], args, flags, rest }.
 * `heads` are the command's spellings, whole: ["omega mcp", "omega mcps"] or ["agent-harness"].
 */
export function parseUsageLine(line, heads) {
  const body = line.trim().replace(/^\t+/, "").replace(/^usage:\s+/i, "");
  const head = new RegExp(`^(?:${heads.map(escapeRe).join("|")})(\\s.*)?$`).exec(body);
  if (!head) return undefined;
  // Three or more spaces before a word or "(" start a trailing note; before "-", "[" or "<" the usage goes on.
  const rest = head[1] ?? "";
  // "omega setup      guided first-run setup": a gap right after the command is a description, not usage.
  const [usageText, ...noteParts] = /^\s{3,}(?=[A-Za-z(])/.test(rest) ? ["", rest.trim()] : rest.trim().split(/\s{3,}(?=[A-Za-z(])|\s{2}(?=\()/);
  if (/^(—|–|-\s|:)/.test(usageText.trim())) return undefined; // "omega mcp — manage ..." is a title line, not usage
  const tokens = splitTop(usageText);
  const chain = [];
  // Per chain level: written as `<a|b|c>`, a placeholder for "one of these commands".
  const angled = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    const alternatives = token.replace(/^<(.*\|.*)>$/, "$1").split("|");
    if (alternatives.every((part) => WORD.test(part))) {
      chain.push(alternatives);
      angled.push(/^<.*\|.*>$/.test(token));
      index += 1;
      continue;
    }
    break;
  }
  // Listing prose that follows the syntax with a narrow gap is a note, not arguments:
  //   omega chat [--backend <vendor>] [--model <id>]  start the terminal chat experience
  //   omega bench score-loop-repair-chain Dry-run or execute the full repair lane.
  const proseAt = proseStart(tokens, index);
  let syntax = usageText;
  if (proseAt !== undefined) {
    syntax = tokens.slice(0, proseAt).join(" ");
    noteParts.unshift(tokens.slice(proseAt).join(" "));
  }
  const out = { args: [], flags: [] };
  for (const part of splitFlagAlternatives(tokens.slice(index, proseAt).join(" "))) parseTokens(splitTop(part), false, out);
  // `source` is the usage as syntax (prefix + usage, trailing description removed); `raw` keeps the whole line.
  const prefix = body.slice(0, body.length - rest.length).trim();
  return { chain, angled, ...out, source: `${prefix} ${syntax}`.trim(), raw: body, usageText: syntax, note: noteParts.join(" ").trim() };
}

const PROSE_WORD = /^[a-z]+(?:-[a-z]+)*[,.;:]?$/;
const CAPITALIZED = /^[A-Z][a-z]+(?:-[a-z]+)?$/;

/**
 * Index of the first token, after the command words, that starts a sentence rather than syntax: a
 * capitalized word followed by a plain word ("Dry-run or ..."), or three plain lowercase words in a
 * row ("start the terminal ..."). A flag value is one token, so three plain words are never syntax.
 */
export function proseStart(tokens, from) {
  for (let i = from; i < tokens.length; i += 1) {
    const [a, b, c] = [tokens[i], tokens[i + 1], tokens[i + 2]];
    if (CAPITALIZED.test(a) && b !== undefined && PROSE_WORD.test(b)) return i;
    if (PROSE_WORD.test(a) && b !== undefined && PROSE_WORD.test(b) && c !== undefined && PROSE_WORD.test(c)) return i;
  }
  return undefined;
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Flag-table lines: `  --backend echo       the offline echo model`. Continuation lines are indented past the
 * description column. Returns { entries: [{ name, form, text }], consumed: Set<line index> }.
 */
export function parseFlagTable(lines) {
  const entries = [];
  const consumed = new Set();
  let current;
  let column = 0;
  lines.forEach((line, index) => {
    // A long flag form on its own line, its description on the deeper-indented line below:
    //   --compose-dependency-service <svc>
    //                           Start this Compose dependency before the worker container.
    const bareRow = /^(\s{1,8})(--?[A-Za-z][A-Za-z0-9-]*(?:[ =][^\s]+)*)\s*$/.exec(line);
    if (bareRow && !/^\s*omega\s/.test(line) && /^\s{9,}[A-Za-z(]/.test(lines[index + 1] ?? "")) {
      const form = bareRow[2].trim();
      current = { name: /^(--?[A-Za-z][A-Za-z0-9-]*)/.exec(form)[1], form, text: "" };
      column = 9;
      entries.push(current);
      consumed.add(index);
      return;
    }
    const row = /^(\s{1,8})((?:--?[A-Za-z][A-Za-z0-9-]*)(?:[ =][^\s].*?)?)(\s{2,})(\S.*)$/.exec(line);
    if (row && /^--?[A-Za-z]/.test(row[2]) && !/^\s*omega\s/.test(line)) {
      const form = row[2].trim();
      current = { name: /^(--?[A-Za-z][A-Za-z0-9-]*)/.exec(form)[1], form, text: row[4].trim() };
      column = row[1].length + row[2].length + row[3].length;
      entries.push(current);
      consumed.add(index);
      return;
    }
    if (current && /^\s{9,}\S/.test(line) && line.search(/\S/) >= Math.min(column, 12)) {
      current.text = current.text ? `${current.text} ${line.trim()}` : line.trim();
      consumed.add(index);
      return;
    }
    current = undefined;
  });
  return { entries, consumed };
}

// "Default: local." as a sentence of its own; "Default: no cap" is prose, not a value.
const DEFAULT_SENTENCE = /(^|[.;]\s+)Default:\s+([^\s,;)]+?)\.?(?=\s+[A-Z(]|\s*$)/;

/** A literal default named in the text: "(default 127.0.0.1)", "Default: local.", "defaults to 30". One token only. */
export function defaultFrom(text) {
  const parens = /\((?:the )?default[: ]+([^\s);,]+)\)/i.exec(text) ?? /\((?:the )?default[: ]+([^\s);,]+)[;,]/i.exec(text);
  if (parens) return parens[1].replace(/[.;]$/, "");
  const sentence = DEFAULT_SENTENCE.exec(text);
  if (sentence) return sentence[2];
  const phrase = /\bdefaults? (?:to|is|=)\s+([^\s,.;)]+)(?=[.,;)]|\s*$)/i.exec(text);
  return phrase ? phrase[1] : undefined;
}

/**
 * The text without the clause that states its default, so the default is said once (in the Default
 * column): "how many rows (default 10)" -> "how many rows"; "Choose the sandbox. Default: local." and
 * "Job name. Defaults to main." -> the first sentence alone. Other wordings ("defaults to 30 when ...")
 * carry more than the default and stay.
 */
export function withoutDefault(text) {
  return String(text)
    .replace(/\s*\((?:the )?default[: ]+[^\s);,]+\)/i, "")
    .replace(DEFAULT_SENTENCE, "$1")
    .replace(/(^|[.;]\s+)Defaults? (?:to|is)\s+[^\s,;)]+\.(?=\s|$)/, "$1")
    .replace(/\s+([.;,])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** The environment variable that SETS a flag: only when the text says so ("default: X", "falls back to X", "env X"). */
export function envFrom(text) {
  const named = new RegExp(`\\b(?:default|defaults to|falls back to|fallback|read from|set by|env(?:ironment)?(?: var(?:iable)?)?)\\b[:\\s]*\\(?\\$?${ENV.source}`).exec(text);
  return named?.[1];
}
