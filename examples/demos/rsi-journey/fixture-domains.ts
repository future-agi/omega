// The fixture domain check of the journey (ported from the RSI demo, part b): every hostname and email
// domain in the model's recorded replies, and in the printed lines, must be a reserved name (RFC 2606,
// RFC 6761): it ends in .example, .test or .invalid, or it is localhost. A committed example must not put
// an invented contact point on a domain a real company may own (a model asked about Brightdesk can write
// billing@brightdesk.com).
//
//   node --import tsx examples/demos/rsi-journey/fixture-domains.ts <fixture.json>
//
// Prints `FIXTURE-DOMAIN-REFUSED <domain>` (the domain only, never the reply) for each other domain and
// exits 1. When there is none it prints `FIXTURE-DOMAINS-OK <n> replies` and exits 0; record.sh accepts a
// fixture only on that line, so a check that did not run counts as a refusal. Exits 2 when the fixture
// cannot be read.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** What a hostname may end in: the reserved top-level names of RFC 2606. */
const RESERVED_SUFFIXES = [".example", ".test", ".invalid"] as const;

/** True when `domain` is a reserved name: under .example, .test or .invalid, or exactly localhost. */
export function domainAllowed(domain: string): boolean {
  const d = domain.toLowerCase().replace(/\.$/, "");
  return d === "localhost" || RESERVED_SUFFIXES.some((suffix) => d.endsWith(suffix) && d.length > suffix.length);
}

/**
 * File extensions that end a bare dotted name (`invoice.pdf`, `selected.agent.json`), so that name is read
 * as a file, not a hostname. None of them is a delegated top-level domain: extensions that are (`.zip`,
 * `.mov`, `.md`, `.sh`, `.py`, `.app`) are left out, so a name ending in one is checked as a hostname.
 * A name after `@` or `://`, or followed by `/` or a `:port`, is always a hostname.
 */
/** Public suffixes a bare name in code is still read with (so prose that looks like code cannot hide a real domain). */
const PUBLIC_SUFFIXES = new Set([
  "com", "net", "org", "info", "biz", "io", "co", "ai", "dev", "app", "cloud", "xyz", "site", "online", "tech", "shop", "store",
  "gov", "edu", "mil", "int", "uk", "de", "fr", "jp", "cn", "ru", "us", "ca", "au", "nl", "eu", "br", "es", "it", "ch", "se"
]);
const FILE_EXTENSIONS = new Set([
  "json", "jsonl", "csv", "tsv", "txt", "pdf", "png", "jpg", "jpeg", "gif", "svg", "webp", "gz", "tgz", "tar",
  "xml", "html", "htm", "yaml", "yml", "toml", "ini", "log", "js", "mjs", "cjs", "ts", "tsx", "doc", "docx",
  "xls", "xlsx", "ppt", "pptx", "mp4", "wav", "mp3", "exe", "dmg", "apk", "cast", "ics", "vcf", "rtf"
]);

// Label characters are any letter or digit (so an internationalized name is read whole), with inner hyphens.
// `_` and `-` are not name characters at the edges, so Markdown emphasis (`_billing@x.com_`) is still read.
const CH = String.raw`\p{L}\p{M}\p{N}`;
const LABEL = String.raw`[\p{L}\p{N}](?:[${CH}-]*[${CH}])?`;
const NOT_BEFORE = String.raw`(?<![${CH}])`;
const NOT_AFTER = String.raw`(?![${CH}@]|-[${CH}]|\.[${CH}])`;
/**
 * A dotted name: labels, and a last label that starts with a letter and is at least two characters long (so
 * `e.g` and `3.5` are not names). It may not start or end inside a word, and an email's local part
 * (`first.last@`) is not a name.
 */
const DOTTED_NAME = new RegExp(String.raw`${NOT_BEFORE}((?:${LABEL}\.)+\p{L}[${CH}-]*[${CH}])${NOT_AFTER}`, "giu");
/** A host of one label: after `://`, or after an email's local part and `@` (`https://brightdesk/`, `ops@brightdesk`). */
const SINGLE_LABEL_HOST = new RegExp(String.raw`(?:\/\/|(?<=[${CH}._%+-])@)(${LABEL})${NOT_AFTER}`, "giu");
/** localhost on its own (`localhost:8080`). */
const LOCALHOST = new RegExp(String.raw`(?<![${CH}.])(localhost)${NOT_AFTER}`, "giu");
/** Full stops other scripts use between labels (U+3002, U+FF0E, U+FF61), read as `.`. */
const OTHER_DOTS = /[。．｡]/g;

/**
 * The hostnames and email domains in `text`, lower case, each once, in order of first appearance. With
 * `hostOnly` (text that is program code), a bare dotted name counts only in a host context (after `@` or
 * `://`, or followed by `/` or `:port`), so `input.deliveredOn` or `Date.UTC` is not read as a hostname
 * while `billing@brightdesk.com` and `https://brightdesk.com/` in the code still are.
 */
export function domainsIn(input: string, hostOnly = false): string[] {
  const text = input.replace(OTHER_DOTS, ".");
  const found: { at: number; name: string }[] = [];
  for (const match of text.matchAll(DOTTED_NAME)) {
    const name = match[1]!.toLowerCase();
    const at = match.index!;
    const before = text.slice(Math.max(0, at - 2), at);
    const after = text.slice(at + match[0].length, at + match[0].length + 2);
    const hostContext = before.endsWith("@") || before.endsWith("//") || after.startsWith("/") || /^:\d/.test(after);
    const lastLabel = name.slice(name.lastIndexOf(".") + 1);
    // In code a bare dotted name is a member access (`input.deliveredOn`, `Date.UTC`) unless it is written in
    // lower case, ends in a common public suffix and is not called: `brightdesk.com` is a name even in code.
    const publicName = PUBLIC_SUFFIXES.has(lastLabel) && match[1] === name && !after.startsWith("(");
    if (!hostContext && ((hostOnly && !publicName) || FILE_EXTENSIONS.has(lastLabel))) continue;
    found.push({ at, name });
  }
  for (const pattern of [SINGLE_LABEL_HOST, LOCALHOST]) {
    for (const match of text.matchAll(pattern)) found.push({ at: match.index!, name: match[1]!.toLowerCase() });
  }
  return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.name))];
}

/**
 * True when `text` is program code (a forged tool's source or tests): it has a code statement or arrow
 * function on its own terms. Fenced Markdown code blocks are handled by `refusedDomains`.
 */
export function looksLikeCode(text: string): boolean {
  return /=>|\bfunction\s*\(|\breturn\b[^.\n]*;|\b(const|let|var)\s+[A-Za-z_$][\w$]*\s*=|\bexport\s+(default|function|const)\b|\bimport\s.*\bfrom\s/.test(text);
}

/**
 * The domains in `text` that are not reserved names: what the check refuses. Program code (a fenced block,
 * or a whole string that looks like code) is read with `hostOnly`, so its member accesses are not domains.
 */
export function refusedDomains(text: string): string[] {
  const fences = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const prose = text.replace(/```[^\n]*\n[\s\S]*?```/g, " ");
  const found = looksLikeCode(prose) ? domainsIn(prose, true) : domainsIn(prose);
  for (const code of fences) found.push(...domainsIn(code, true));
  return [...new Set(found)].filter((domain) => !domainAllowed(domain));
}

/** Every string inside a JSON value (a tool call's arguments, a tool_use input). */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object") for (const item of Object.values(value)) strings(item, out);
  return out;
}

/** Tool call arguments as the model wrote them: the strings in their JSON, or the raw text if it is not JSON. */
function argumentText(raw: string): string[] {
  try {
    return strings(JSON.parse(raw));
  } catch {
    return [raw];
  }
}

/** A block of model reasoning: the fixture keeps only a placeholder for it. */
const REASONING = new Set(["thinking", "redacted_thinking"]);

function sseData(body: string): string[] {
  const data: string[] = [];
  for (const block of body.replace(/\r\n/g, "\n").split("\n\n")) {
    const lines = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
    if (lines.length > 0) data.push(lines.join("\n"));
  }
  return data;
}

const parse = (text: string): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {});

/**
 * The text the model wrote in one recorded reply: message content (a string or parts), refusals, tool call
 * arguments (a string or an object), and every string in any other non-reasoning block. A
 * stream's pieces are joined per block first, so a domain split across chunks is still found. Reasoning is
 * not read: the fixture keeps only a placeholder for it. A body that is not JSON (or JSON in neither format) is
 * read whole.
 */
export function replyText(contentType: string, body: string): string[] {
  const stream = /^text\/event-stream/.test(contentType);
  const objects = stream ? sseData(body).filter((d) => d !== "[DONE]").map(parse) : [parse(body)];
  if (objects.some((o) => o === undefined)) return [body];
  const pieces = new Map<string, string>();
  const add = (key: string, text: unknown): void => {
    if (typeof text === "string" && text !== "") pieces.set(key, (pieces.get(key) ?? "") + text);
  };
  const tools: string[] = [];
  let known = false;
  for (const o of objects as Record<string, unknown>[]) {
    // OpenAI-compatible: a whole message, or stream deltas.
    if (Array.isArray(o.choices)) {
      known = true;
      for (const choice of o.choices) {
        const c = record(choice);
        for (const [kind, part] of [["message", c.message], ["delta", c.delta]] as const) {
          if (part === undefined) continue;
          const p = record(part);
          const at = `${kind}:${String(c.index ?? 0)}`;
          // Content is a string, or an array of parts: every string in the parts counts.
          if (typeof p.content === "string") add(`${at}:content`, p.content);
          else tools.push(...strings(p.content));
          add(`${at}:refusal`, p.refusal);
          const calls = Array.isArray(p.tool_calls) ? p.tool_calls : [];
          for (const [i, call] of calls.entries()) {
            const t = record(call);
            const args = record(t.function).arguments;
            if (typeof args === "string") add(`${at}:tool:${String(t.index ?? i)}`, args);
            else tools.push(...strings(args));
          }
          // The older single function_call.
          const fn = record(p.function_call).arguments;
          if (typeof fn === "string") add(`${at}:tool:function_call`, fn);
          else tools.push(...strings(fn));
        }
      }
    }
    // Anthropic: a whole message, or stream events.
    if (typeof o.type === "string" && /^(message|content_block)/.test(o.type)) known = true;
    const blocks = o.type === "message" ? o.content : o.type === "message_start" ? record(o.message).content : undefined;
    if (Array.isArray(blocks)) {
      for (const [i, block] of blocks.entries()) {
        const b = record(block);
        if (b.type === "text") add(`block:${i}`, b.text);
        else if (!REASONING.has(String(b.type))) tools.push(...strings(b));
      }
    }
    if (o.type === "content_block_start") {
      const b = record(o.content_block);
      if (b.type === "text") add(`block:${String(o.index)}`, b.text);
      else if (!REASONING.has(String(b.type))) {
        // tool_use, server_tool_use and any other block: every string in it, then its streamed input.
        tools.push(...strings(b));
        pieces.set(`block:${String(o.index)}:json`, "");
      }
    }
    if (o.type === "content_block_delta") {
      const d = record(o.delta);
      if (d.type === "text_delta") add(`block:${String(o.index)}`, d.text);
      else if (d.type === "input_json_delta") add(`block:${String(o.index)}:json`, d.partial_json);
    }
  }
  // A reply in neither wire format: every string in it counts.
  if (!known) return (objects as Record<string, unknown>[]).flatMap((o) => strings(o));
  const texts: string[] = [];
  for (const [key, text] of pieces) {
    if (/:tool:|:json$/.test(key)) texts.push(...argumentText(text));
    else texts.push(text);
  }
  return [...texts, ...tools];
}

interface FixtureLike {
  readonly lines?: readonly string[];
  readonly runs: Record<string, readonly { readonly contentType?: string; readonly body?: string }[]>;
}

/** The replies a fixture holds: every attempt that has a body. */
export function fixtureReplies(fixture: FixtureLike): { contentType: string; body: string }[] {
  return Object.values(fixture.runs).flatMap((attempts) =>
    attempts.filter((a) => typeof a.body === "string").map((a) => ({ contentType: a.contentType ?? "application/json", body: a.body! })));
}

/** The refused domains in every reply a fixture holds and in its printed lines, each once, in order of first appearance. */
export function fixtureRefusedDomains(fixture: FixtureLike): string[] {
  const refused = new Set<string>();
  for (const reply of fixtureReplies(fixture)) {
    for (const text of replyText(reply.contentType, reply.body)) for (const domain of refusedDomains(text)) refused.add(domain);
  }
  // The printed lines are the demo's own words, which name product terms such as `output.contains`: only
  // names in a host context (an email, a URL, a :port or a /path) count there.
  for (const line of fixture.lines ?? []) {
    for (const domain of domainsIn(line, true)) if (!domainAllowed(domain)) refused.add(domain);
  }
  return [...refused];
}

/** True when this file is the script node was started with, also through a symlinked path. */
const isEntry = (): boolean => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isEntry()) {
  const path = process.argv[2];
  let fixture: FixtureLike;
  try {
    if (path === undefined) throw new Error("usage");
    fixture = JSON.parse(readFileSync(path, "utf8")) as FixtureLike;
    if (fixture.runs === null || typeof fixture.runs !== "object") throw new Error("no runs");
  } catch {
    console.error("usage: fixture-domains.ts <fixture.json> (a readable fixture with a runs object)");
    process.exit(2);
  }
  const refused = fixtureRefusedDomains(fixture);
  for (const domain of refused) console.log(`FIXTURE-DOMAIN-REFUSED ${domain}`);
  if (refused.length === 0) console.log(`FIXTURE-DOMAINS-OK ${fixtureReplies(fixture).length} replies`);
  process.exitCode = refused.length > 0 ? 1 : 0;
}
