/**
 * @module harness-os/deliverables/research/normalize
 *
 * Turn a loosely-shaped object (a model's JSON, or a caller-supplied draft) into a valid, well-formed,
 * deterministic {@link ResearchSpec}. The model is capable but not schema-perfect, so this layer is the
 * contract boundary: it coerces types, drops junk, clamps sizes, fills required fields, and guarantees the
 * invariants the renderer relies on — a real title + question, a non-empty executive summary, at least one
 * section with at least one finding, well-formed findings, and a deduped consolidated sources list.
 *
 * ## Source consolidation + citation keying (the load-bearing invariant)
 *
 * Every finding's `sources` are folded — together with any top-level `sources` the model supplied — into ONE
 * ordered, deduped {@link ResearchSpec.sources} list (top-level first, then finding sources in document order).
 * Dedupe + citation matching share {@link sourceKey} (the trimmed lowercase `url`, else the trimmed lowercase
 * `title`), so a finding's citation always resolves to the same `[n]` the sources list shows. The output is
 * deterministic given the same input (no timestamps, no randomness), so a normalized spec is stable to hash.
 *
 * ## Only sources that were given
 *
 * When the request is known, a source stays only when its link or its title stands in the brief or in the source text:
 * nothing in this engine opens a page, so any other source comes from the memory of the model. The same holds for a link
 * in any text of the report. The gate reads the reply before the limits do, so what it takes out uses up no slot.
 */

import { ownField } from "../../../own-fields.js";
import { capped, factsTitle, normalizeFacts } from "../facts.js";
import type {
  ResearchCitation,
  ResearchFinding,
  ResearchGenerationInput,
  ResearchSection,
  ResearchSource,
  ResearchSpec,
  ResearchSpecMetadata
} from "./types.js";
import { RESEARCH_SPEC_VERSION } from "./types.js";

/** Clamp bounds — enough to be a real deep report, capped so a runaway model output stays presentable. */
export const MAX_SECTIONS = 24;
export const MAX_FINDINGS_PER_SECTION = 40;
export const MAX_CITATIONS_PER_FINDING = 16;
export const MAX_SOURCES = 200;
/** The title under which a report cites the source text of the request itself. */
export const SOURCE_TEXT_TITLE = "Source text";
/** Hard caps on free text so one pathological field cannot blow up the render/store. */
const MAX_CLAIM_CHARS = 400;
const MAX_DETAIL_CHARS = 4000;
const MAX_SUMMARY_CHARS = 4000;
const MAX_HEADING_CHARS = 200;

/** Options for {@link normalizeResearchSpec}: the originating input steers carried metadata + title fallback. */
export interface NormalizeResearchOptions {
  readonly input?: ResearchGenerationInput;
  /** Generator identity to stamp into `metadata.generator` when the raw spec carries none. */
  readonly generator?: string;
}

/**
 * The dedupe + citation key for a source or a citation: its trimmed, lowercased `url` when present, else its
 * trimmed, lowercased `title`. Shared by the normalizer (to consolidate) and the renderer/exporter (to resolve
 * a finding's citation to its `[n]`), so the inline markers always agree with the sources list.
 */
export function sourceKey(source: { readonly title?: string; readonly url?: string }): string {
  const url = typeof source.url === "string" ? source.url.trim().toLowerCase() : "";
  if (url.length > 0) {
    return `u:${url}`;
  }
  const title = typeof source.title === "string" ? source.title.trim().toLowerCase() : "";
  return `t:${title}`;
}

/**
 * Build the citation index for a report: map each source's {@link sourceKey} to its 1-based position in the
 * consolidated sources list (first occurrence wins). The renderer + Markdown exporter use it to resolve a
 * finding's citation to its `[n]`.
 */
export function buildCitationIndex(sources: readonly ResearchSource[]): Map<string, number> {
  const index = new Map<string, number>();
  sources.forEach((source, i) => {
    const key = sourceKey(source);
    if (!index.has(key)) {
      index.set(key, i + 1);
    }
  });
  return index;
}

/**
 * Normalize any object into a valid {@link ResearchSpec}. Never throws for merely-messy input — it repairs. It
 * always produces a spec with a non-empty title, question, and executive summary, and at least one section with
 * at least one finding (synthesizing from the summary/prompt when the model returned nothing usable), plus a
 * consolidated, deduped sources list — so the renderer always has a real report to typeset.
 */
export function normalizeResearchSpec(raw: unknown, options: NormalizeResearchOptions = {}): ResearchSpec {
  const input = options.input;
  const reply = isRecord(raw) ? raw : {};
  const gate = givenSourceGate(input, reply.example === true);
  const obj = gate.clean(reply);

  const title: string =
    firstNonEmpty(
      cap(str(obj.title), MAX_HEADING_CHARS),
      cap(str(obj.heading), MAX_HEADING_CHARS),
      input?.prompt !== undefined ? titleFromPrompt(input.prompt) : undefined
    ) ?? "Untitled research report";

  const question: string =
    firstNonEmpty(cap(str(obj.question ?? obj.query ?? obj.brief), MAX_HEADING_CHARS * 2), input?.prompt?.trim()) ??
    title;

  // Sections come first so we can fold their sources into the consolidated list.
  const cut: string[] = [];
  let sections = normalizeSections(obj.sections ?? obj.parts ?? obj.themes ?? obj.body, gate, cut);

  // Consolidate sources: top-level (if any) first, then finding sources in document order, deduped by key.
  const sources = consolidateSources(obj.sources ?? obj.references ?? obj.citations, sections, gate, cut);

  const summary: string =
    firstNonEmpty(
      cap(str(obj.summary ?? obj.executiveSummary ?? obj.overview ?? obj.abstract ?? obj.tldr), MAX_SUMMARY_CHARS),
      synthesizeSummary(sections, question, input)
    ) ?? `This report investigates: ${question}.`;

  if (sections.length === 0) {
    sections = [
      {
        heading: "Findings",
        findings: [{ claim: firstSentence(summary) ?? "Summary", detail: summary }]
      }
    ];
  }

  const metadata = buildMetadata(obj.metadata, input, options.generator, question);
  const removed = gate.removed();
  if (removed > 0) {
    cut.push(`${removed} ${removed === 1 ? "source or link" : "sources or links"} not found in the brief or the source text`);
  }
  // A report without sources says why: nobody gave one, or no finding names one of those that were given.
  const uncited = input !== undefined && input.example !== true && obj.example !== true && sources.length === 0;
  const noneGiven = input?.source === undefined && !/https?:\/\/|www\./i.test(input?.prompt ?? "");
  if (uncited && !noneGiven) {
    cut.push("the given sources (no finding names one)");
  }
  const named = normalizeFacts(obj, input, cut);
  const facts = uncited && noneGiven ? { ...named, missing: [...new Set([...(named.missing ?? []), "sources"])] } : named;

  return {
    version: RESEARCH_SPEC_VERSION,
    title: factsTitle(title, facts),
    question,
    summary,
    sections,
    sources,
    ...(metadata !== undefined ? { metadata } : {}),
    ...facts
  };
}

/** What decides over the sources and links of a report. Without a request (a caller's own draft) everything stays. */
interface SourceGate {
  /** The source when it was given (without a link that was not given), else undefined. `raw` is it as the reply has it. */
  source<T extends ResearchSource>(source: T, raw: unknown): T | undefined;
  /** The reply without the links that nobody gave, in every text it holds; the label of a link stays. */
  clean(reply: Record<string, unknown>): Record<string, unknown>;
  /** How many different sources and links were taken out. */
  removed(): number;
}

/** Scripts written without spaces, so that the next word can stand right behind a link. */
const NO_SPACES = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}`;
const SCHEME = String.raw`(?:https?:\/\/|(?<![\p{L}\p{N}_.\/-])www\.)`;
const ENDS = String.raw`\s<>()[\]{}"|\\^${"`"}\u3000-\u303f\uff01-\uff20“”„«»…`;
const PATH = String.raw`(?:[^${ENDS}${NO_SPACES}]|\([^\s<>()]*\))`;
/**
 * An address inside of a sentence, up to a blank, a quote or an East Asian mark or letter. Such a letter belongs to it
 * only in a host that begins with one, and brackets only in pairs. A path behind such a host begins with "/" or "(", so
 * that a long address is read in one way only.
 */
const BARE = String.raw`${SCHEME}(?:(?=[${NO_SPACES}])[^${ENDS}/]+(?:(?=[/(])${PATH}+)?|${PATH}+)`;
/** `[label](address "title")`, `(address)`, `<address>` and an address without anything around it. */
const LINK = new RegExp(
  [
    String.raw`!?\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*<?(${SCHEME}(?:[^\s<>()]|\([^\s<>()]*\))+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)`,
    String.raw`[ \t]?\(\s*<?(${BARE})>?\s*\)`,
    String.raw`[ \t]?<(${SCHEME}[^\s<>]+)>`,
    String.raw`[ \t]?(${BARE})`
  ].join("|"),
  "giu"
);

/**
 * What may stand before an address in the given text, and behind it: nothing that makes it another address. The "?" of a
 * question that ends in the address, and the marks of emphasis around it, do not. "page_(b)" is another one than "page".
 */
const LINK_STARTS = /(?:^|[^\w.@-])(?:www\.)?$/;
const LINK_ENDS = new RegExp(String.raw`^/?(?:[?~_]{1,9}(?!(?<=_)[(${NO_SPACES}]))?(?![\w/?&=%#~+-]|\.\w|(?![${NO_SPACES}])\p{L})`, "u");

/** "www.example.org/plan" or "example.org": a host with a point in it and a last part of letters, and what follows it. */
const ADDRESS_WITHOUT_SCHEME = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:\p{L}{2,}|xn--[a-z\d-]+)(?::\d+)?(?:[/?#]\S*)?$/iu;

/** An address up to a letter or mark that can also stand behind one. */
const LINK_RUN = /[\w./?&=%#~+-]+|[^\w./?&=%#~+\s-]/g;

function withoutEndMarks(run: string): string {
  return run.replace(/(?<![./?~_-])[./?~_-]+$/, "");
}

/** What a run is looked up by. Of a long one the length and both ends: addresses that begin alike keep different keys. */
function linkKey(run: string): string {
  return run.length <= 128 ? run : `${run.length} ${run.slice(0, 64)} ${run.slice(-64)}`;
}

/** Every place of a text where an address can begin, by its {@link linkKey}: to find a link needs no search of the text. */
function linkPlaces(text: string): Map<string, number[]> {
  const places = new Map<string, number[]>();
  for (const { 0: found, index } of text.matchAll(LINK_RUN)) {
    const run = withoutEndMarks(found);
    const add = (at: number): void => {
      const key = linkKey(run.slice(at));
      const known = places.get(key);
      if (known === undefined) places.set(key, [index + at]);
      else known.push(index + at);
    };
    for (const { 0: word, index: at } of run.matchAll(/[\w.-]+|[^\w.-]/g)) {
      add(at);
      if (word.startsWith("www.") && word.length > 4) add(at + 4);
    }
  }
  return places;
}

function givenSourceGate(input: ResearchGenerationInput | undefined, example: boolean): SourceGate {
  if (input === undefined || example || input.example === true) {
    return { source: (entry) => entry, clean: (reply) => reply, removed: () => 0 };
  }
  const given = flat(`${input.prompt}\n${input.focus ?? ""}\n${input.source ?? ""}`);
  let places: Map<string, number[]> | undefined;
  const refused = new Set<string>();
  const hasUrl = (url: string, inText = false): boolean => {
    const bare = flat(url).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/^(?:dx\.)?doi\.org\/(?=10\.)/, "").replace(/(?<!\/)\/+$/, "");
    // "https://..." names no host: in a text that is no link, and as a source it leads nowhere.
    if (bare === "") return inText;
    places ??= linkPlaces(given);
    const key = linkKey(withoutEndMarks(bare.match(LINK_RUN)?.[0] ?? ""));
    return (places.get(key) ?? []).some((at) => {
      const end = at + bare.length;
      return given.startsWith(bare, at) && LINK_STARTS.test(given.slice(Math.max(0, at - 5), at)) && LINK_ENDS.test(given.slice(end, end + 12));
    });
  };
  const hasTitle = (title: string): boolean =>
    (input.source !== undefined && title === SOURCE_TEXT_TITLE) ||
    new RegExp(`(?<![a-z0-9])${escapeRegExp(flat(title))}(?![a-z0-9])`).test(given);

  /**
   * Whether the reply names a given address without "https://". Such an address is no link, but its source was given.
   * `source` often holds the name of a publisher, such as "Booking.com": there only "www." or a path makes it an address.
   */
  const namesGivenAddress = (raw: unknown): boolean =>
    isRecord(raw) &&
    ["url", "href", "link", "source"].some((field) => {
      const value = ownField(raw, field);
      return typeof value === "string" && isAddressWithoutScheme(value) && (field !== "source" || /^\s*www\.|\//i.test(value)) && hasUrl(value);
    });
  const isAddressWithoutScheme = (value: string): boolean => ADDRESS_WITHOUT_SCHEME.test(value.trim());
  /** Whether a title is an address that nobody gave: a given address beside it does not bring it into the report. */
  const isMadeAddress = (title: string): boolean => (isUrl(title) || isAddressWithoutScheme(title)) && !hasUrl(title);

  const source = <T extends ResearchSource>(entry: T, raw: unknown): T | undefined => {
    const url = Object.hasOwn(entry, "url") ? entry.url : undefined;
    if (url !== undefined && hasUrl(url)) return entry;
    if (url !== undefined) refused.add(sourceKey({ url }));
    if ((isUrl(entry.title) ? hasUrl(entry.title) : hasTitle(entry.title)) || (namesGivenAddress(raw) && !isMadeAddress(entry.title))) {
      return Object.fromEntries(Object.entries(entry).filter(([field]) => field !== "url")) as unknown as T;
    }
    refused.add(sourceKey(entry));
    return undefined;
  };
  const text = (value: string): string =>
    value.replace(LINK, (link: string, label?: string, target?: string, bracketed?: string, angled?: string, bare?: string) => {
      const found = (target ?? bracketed ?? angled ?? bare)!;
      // The point or comma behind a bare address belongs to the sentence.
      const address = target === undefined ? found.replace(/(?<![.,;:!?'*_~])[.,;:!?'*_~]+$/, "") : found;
      const words = label === undefined ? undefined : text(label);
      if (hasUrl(address, true)) return words === undefined ? link : link.replace(label!, () => words || address);
      refused.add(sourceKey({ url: address }));
      return words ?? (bare === undefined ? "" : found.slice(address.length));
    });
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(clean);
    // The address field of a source is not text: `source` decides over it.
    return isRecord(value)
      ? Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, /^(?:url|href|link)$/.test(field) ? entry : clean(entry)]))
      : value;
  };
  return { source, clean: (reply) => clean(reply) as Record<string, unknown>, removed: () => refused.size };
}

/**
 * One line of lower case text, so that a title is found across line breaks, and a title or a link also when the two
 * sides write an umlaut, a quote or an "&" in another way.
 */
function flat(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/(?:%[89a-f][0-9a-f])+/gi, (code) => {
      try {
        return decodeURIComponent(code);
      } catch {
        return code;
      }
    })
    .normalize("NFC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”„]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Coerce a loose list of sections into well-formed {@link ResearchSection}s, dropping empties + capping count. */
function normalizeSections(raw: unknown, gate: SourceGate, cut: string[]): ResearchSection[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const sections = raw.map((entry) => normalizeSection(entry, gate, cut)).filter((section): section is ResearchSection => section !== undefined);
  return capped(sections, MAX_SECTIONS, "sections", cut);
}

function normalizeSection(raw: unknown, gate: SourceGate, cut: string[]): ResearchSection | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const heading = cap(firstNonEmpty(str(raw.heading), str(raw.title), str(raw.theme), str(raw.name)), MAX_HEADING_CHARS);
  const summary = cap(str(raw.summary ?? raw.focus ?? raw.intro ?? raw.overview), MAX_DETAIL_CHARS);
  const findings = capped(
    normalizeFindings(raw.findings ?? raw.points ?? raw.items ?? raw.claims ?? raw.bullets, gate, cut),
    MAX_FINDINGS_PER_SECTION,
    `findings under "${heading ?? "Findings"}"`,
    cut
  );
  if (heading === undefined && findings.length === 0) {
    return undefined;
  }
  return {
    heading: heading ?? "Findings",
    ...(summary !== undefined ? { summary } : {}),
    findings: findings.length > 0 ? findings : [{ claim: summary ?? (heading ?? "Overview"), detail: summary ?? "" }]
  };
}

/** Coerce a loose list of findings into well-formed {@link ResearchFinding}s, dropping empties. */
function normalizeFindings(raw: unknown, gate: SourceGate, cut: string[]): ResearchFinding[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const findings: ResearchFinding[] = [];
  for (const entry of raw) {
    const finding = normalizeFinding(entry, gate, cut);
    if (finding !== undefined) {
      findings.push(finding);
    }
  }
  return findings;
}

function normalizeFinding(raw: unknown, gate: SourceGate, cut: string[]): ResearchFinding | undefined {
  // A bare string is a claim with no separate detail.
  if (typeof raw === "string") {
    const claim = cap(str(raw), MAX_CLAIM_CHARS);
    return claim !== undefined ? { claim, detail: "" } : undefined;
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  let claim = cap(firstNonEmpty(str(raw.claim), str(raw.title), str(raw.point), str(raw.heading), str(raw.finding)), MAX_CLAIM_CHARS);
  let detail = cap(firstNonEmpty(str(raw.detail), str(raw.body), str(raw.description), str(raw.evidence), str(raw.text), str(raw.explanation)), MAX_DETAIL_CHARS);

  if (claim === undefined && detail === undefined) {
    return undefined;
  }
  // A finding needs a claim; derive a concise lead from the detail when the model only gave prose.
  if (claim === undefined) {
    claim = firstSentence(detail!) ?? detail!;
  }
  if (detail === undefined) {
    detail = "";
  }
  const sources = capped(
    normalizeCitations(raw.sources ?? raw.references ?? raw.citations ?? raw.evidence_sources, gate),
    MAX_CITATIONS_PER_FINDING,
    `sources of the finding "${cap(claim, 80)}"`,
    cut
  );
  return {
    claim,
    detail,
    ...(sources.length > 0 ? { sources } : {})
  };
}

/** Coerce a loose list of finding citations into `{ title, url? }`, dropping empties and what was not given. */
function normalizeCitations(raw: unknown, gate: SourceGate): ResearchCitation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const citations: ResearchCitation[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const listed = normalizeCitation(entry);
    const citation = listed !== undefined ? gate.source(listed, entry) : undefined;
    if (citation === undefined) {
      continue;
    }
    const key = sourceKey(citation);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    citations.push(citation);
  }
  return citations;
}

function normalizeCitation(raw: unknown): ResearchCitation | undefined {
  if (typeof raw === "string") {
    const value = str(raw);
    if (value === undefined) {
      return undefined;
    }
    return isUrl(value) ? { title: value, url: value } : { title: cap(value, MAX_HEADING_CHARS)! };
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const url = cleanUrl(raw.url ?? raw.href ?? raw.link);
  const title = cap(firstNonEmpty(str(raw.title), str(raw.name), str(raw.source), url), MAX_HEADING_CHARS);
  if (title === undefined) {
    return undefined;
  }
  return { title, ...(url !== undefined ? { url } : {}) };
}

/**
 * Build the report's consolidated sources list: any top-level sources first, then every finding's sources in
 * document order, deduped by {@link sourceKey}. A later occurrence enriches a bare entry with a `note`/`url` it
 * lacked. This is the numbered list the citations index against.
 */
function consolidateSources(
  topLevel: unknown,
  sections: readonly ResearchSection[],
  gate: SourceGate,
  cut: string[]
): ResearchSource[] {
  const byKey = new Map<string, { title: string; url?: string; note?: string }>();
  const order: string[] = [];

  const add = (title: string, url: string | undefined, note: string | undefined): void => {
    const key = sourceKey(url !== undefined ? { title, url } : { title });
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { title, ...(url !== undefined ? { url } : {}), ...(note !== undefined ? { note } : {}) });
      order.push(key);
      return;
    }
    // Enrich an earlier bare entry with fields a later occurrence supplies.
    if (existing.url === undefined && url !== undefined) existing.url = url;
    if (existing.note === undefined && note !== undefined) existing.note = note;
  };

  if (Array.isArray(topLevel)) {
    for (const entry of topLevel) {
      const listed = normalizeSource(entry);
      const s = listed !== undefined ? gate.source(listed, entry) : undefined;
      if (s !== undefined) {
        add(s.title, s.url, s.note);
      }
    }
  }
  for (const section of sections) {
    for (const finding of section.findings) {
      for (const citation of finding.sources ?? []) {
        add(citation.title, citation.url, undefined);
      }
    }
  }

  return capped(order, MAX_SOURCES, "sources", cut).map((key) => {
    const s = byKey.get(key)!;
    return {
      title: s.title,
      ...(s.url !== undefined ? { url: s.url } : {}),
      ...(s.note !== undefined ? { note: s.note } : {})
    };
  });
}

function normalizeSource(raw: unknown): ResearchSource | undefined {
  if (typeof raw === "string") {
    const value = str(raw);
    if (value === undefined) {
      return undefined;
    }
    return isUrl(value) ? { title: value, url: value } : { title: cap(value, MAX_HEADING_CHARS)! };
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const url = cleanUrl(raw.url ?? raw.href ?? raw.link);
  const title = cap(firstNonEmpty(str(raw.title), str(raw.name), str(raw.source), url), MAX_HEADING_CHARS);
  if (title === undefined) {
    return undefined;
  }
  const note = cap(str(raw.note ?? raw.annotation ?? raw.relevance ?? raw.description), MAX_HEADING_CHARS * 2);
  return {
    title,
    ...(url !== undefined ? { url } : {}),
    ...(note !== undefined ? { note } : {})
  };
}

/** Synthesize an executive summary from the section headings when the model omitted one. */
function synthesizeSummary(
  sections: readonly ResearchSection[],
  question: string,
  input: ResearchGenerationInput | undefined
): string | undefined {
  if (sections.length === 0) {
    return input?.prompt !== undefined ? `This report investigates: ${input.prompt.trim()}.` : undefined;
  }
  const themes = sections
    .map((s) => s.heading)
    .filter((h) => h.length > 0)
    .slice(0, 6);
  if (themes.length === 0) {
    return undefined;
  }
  return `This report examines ${question} across ${sections.length} area${sections.length === 1 ? "" : "s"}: ${themes.join("; ")}.`;
}

function buildMetadata(
  rawMeta: unknown,
  input: ResearchGenerationInput | undefined,
  generator: string | undefined,
  question: string
): ResearchSpecMetadata | undefined {
  const meta = isRecord(rawMeta) ? rawMeta : {};
  const prompt = str(meta.prompt) ?? input?.prompt;
  const topic = cap(str(meta.topic ?? meta.subject), MAX_HEADING_CHARS) ?? topicFromQuestion(question);
  const audience = cap(str(meta.audience), MAX_HEADING_CHARS) ?? input?.audience;
  const gen = str(meta.generator) ?? generator;
  const result: ResearchSpecMetadata = {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(topic !== undefined ? { topic } : {}),
    ...(audience !== undefined ? { audience } : {}),
    ...(gen !== undefined ? { generator: gen } : {})
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

/** A short topic noun phrase derived from the question (drops a leading interrogative). */
function topicFromQuestion(question: string): string | undefined {
  const cleaned = question
    .trim()
    .replace(/^(what|which|how|why|when|where|who|is|are|do|does|should|can|will)\b[\s,:]*/i, "")
    .replace(/(?<!\?)\?+\s*$/, "");
  const capped = cap(cleaned, MAX_HEADING_CHARS);
  return capped !== undefined && capped.length > 0 ? capped : undefined;
}

function titleFromPrompt(prompt: string): string {
  const cleaned = prompt
    .trim()
    .replace(/^(research|investigate|analyze|analyse|study|explore|report on|write a report on|deep dive on)\s+(into|on|about|the|a|an)?\s*/i, "")
    .replace(/(?<!\?)\?+\s*$/, "");
  const firstLine = cleaned.split("\n")[0]!.trim();
  const capped = firstLine.length > 90 ? `${textStart(firstLine, 87)}…` : firstLine;
  return capped.length > 0 ? capped.charAt(0).toUpperCase() + capped.slice(1) : "Untitled research report";
}

/** First sentence of a text run (for deriving a claim lead), bounded so a runaway run stays a lead. */
function firstSentence(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const match = /^(.*?[.!?])(\s|$)/.exec(trimmed);
  const sentence = match !== null ? match[1]!.trim() : trimmed;
  return sentence.length > 140 ? `${textStart(sentence, 137)}…` : sentence;
}

function isUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value.trim());
}

/** Accept only http(s) urls (so a citation link can never carry a `javascript:`/`data:` scheme). */
function cleanUrl(value: unknown): string | undefined {
  const s = str(value);
  if (s === undefined) {
    return undefined;
  }
  return isUrl(s) ? s.trim() : undefined;
}

/** Truncate a string to a hard char cap with an ellipsis, or return undefined when empty. */
function cap(value: string | undefined, max: number): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value.length > max ? `${textStart(value, max - 1)}…` : value;
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { textStart } from "../../../society-text-cut.js";
