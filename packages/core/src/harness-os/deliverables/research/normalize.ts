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
 * nothing in this engine opens a page, so any other source comes from the memory of the model.
 */

import { capped, factsTitle, normalizeFacts, type DeliverableFactsInput } from "../facts.js";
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
  const obj = isRecord(raw) ? raw : {};
  const input = options.input;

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
  const gate = givenSourceGate(input, obj.example === true);
  let sections = normalizeSections(obj.sections ?? obj.parts ?? obj.themes ?? obj.body, cut).map(gate.section);

  // Consolidate sources: top-level (if any) first, then finding sources in document order, deduped by key.
  const sources = consolidateSources(obj.sources ?? obj.references ?? obj.citations, sections, gate.source);

  const summary: string =
    firstNonEmpty(
      gate.text(cap(str(obj.summary ?? obj.executiveSummary ?? obj.overview ?? obj.abstract ?? obj.tldr), MAX_SUMMARY_CHARS)),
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
    cut.push(`${removed} source${removed === 1 ? "" : "s"} that nobody gave`);
  }
  const named = normalizeFacts(obj, input, cut);
  const facts =
    input !== undefined && named.example !== true && sources.length === 0
      ? { ...named, missing: [...new Set([...(named.missing ?? []), "sources"])] }
      : named;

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

/** What decides over the sources of a report. Without a request (a caller's own draft) everything stays. */
interface SourceGate {
  /** The source when it was given (without a link that was not given), else undefined. */
  source<T extends ResearchSource>(source: T): T | undefined;
  /** A text without the links that nobody gave; their labels stay. */
  text(text: string | undefined): string | undefined;
  section(section: ResearchSection): ResearchSection;
  /** How many different sources were taken out. */
  removed(): number;
}

function givenSourceGate(input: (DeliverableFactsInput & { readonly prompt: string }) | undefined, example: boolean): SourceGate {
  const open = input === undefined || example || input.example === true;
  const given = open ? "" : flat(`${input.prompt}\n${input.source ?? ""}`);
  const refused = new Set<string>();
  const hasUrl = (url: string): boolean => {
    const bare = escapeRegExp(flat(url).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, ""));
    return new RegExp(`(?<![\\w.-])(?:www\\.)?${bare}/?(?![\\w/?&=%#~+-]|\\.\\w)`).test(given);
  };
  const hasTitle = (title: string): boolean =>
    (input?.source !== undefined && title === SOURCE_TEXT_TITLE) ||
    new RegExp(`(?<![a-z0-9])${escapeRegExp(flat(title))}(?![a-z0-9])`).test(given);

  const source = <T extends ResearchSource>(entry: T): T | undefined => {
    const url = Object.hasOwn(entry, "url") ? entry.url : undefined;
    if (open || (url !== undefined && hasUrl(url))) return entry;
    if (!isUrl(entry.title) && hasTitle(entry.title)) {
      return Object.fromEntries(Object.entries(entry).filter(([field]) => field !== "url")) as unknown as T;
    }
    refused.add(sourceKey(entry));
    return undefined;
  };
  const text = (value: string | undefined): string | undefined =>
    open ? value : value?.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]*)\)/gi, (link, label: string, url: string) => (hasUrl(url) ? link : label));

  return {
    source,
    text,
    section: (section) =>
      open
        ? section
        : {
            ...section,
            ...(section.summary !== undefined ? { summary: text(section.summary)! } : {}),
            findings: section.findings.map(({ sources, ...finding }) => {
              const kept = (sources ?? []).map(source).filter((entry): entry is ResearchCitation => entry !== undefined);
              return { ...finding, claim: text(finding.claim)!, detail: text(finding.detail)!, ...(kept.length > 0 ? { sources: kept } : {}) };
            })
          },
    removed: () => refused.size
  };
}

/** One line of lower case text, so that a title is found across line breaks. */
function flat(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Coerce a loose list of sections into well-formed {@link ResearchSection}s, dropping empties + capping count. */
function normalizeSections(raw: unknown, cut: string[]): ResearchSection[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const sections = raw.map((entry) => normalizeSection(entry, cut)).filter((section): section is ResearchSection => section !== undefined);
  return capped(sections, MAX_SECTIONS, "sections", cut);
}

function normalizeSection(raw: unknown, cut: string[]): ResearchSection | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const heading = cap(firstNonEmpty(str(raw.heading), str(raw.title), str(raw.theme), str(raw.name)), MAX_HEADING_CHARS);
  const summary = cap(str(raw.summary ?? raw.focus ?? raw.intro ?? raw.overview), MAX_DETAIL_CHARS);
  const findings = capped(
    normalizeFindings(raw.findings ?? raw.points ?? raw.items ?? raw.claims ?? raw.bullets),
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
function normalizeFindings(raw: unknown): ResearchFinding[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const findings: ResearchFinding[] = [];
  for (const entry of raw) {
    const finding = normalizeFinding(entry);
    if (finding !== undefined) {
      findings.push(finding);
    }
  }
  return findings;
}

function normalizeFinding(raw: unknown): ResearchFinding | undefined {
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
  const sources = normalizeCitations(raw.sources ?? raw.references ?? raw.citations ?? raw.evidence_sources);
  return {
    claim,
    detail,
    ...(sources.length > 0 ? { sources } : {})
  };
}

/** Coerce a loose list of finding citations into `{ title, url? }`, dropping empties + capping count. */
function normalizeCitations(raw: unknown): ResearchCitation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const citations: ResearchCitation[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (citations.length >= MAX_CITATIONS_PER_FINDING) {
      break;
    }
    const citation = normalizeCitation(entry);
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
  given: (source: ResearchSource) => ResearchSource | undefined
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
      if (order.length >= MAX_SOURCES) break;
      const listed = normalizeSource(entry);
      const s = listed !== undefined ? given(listed) : undefined;
      if (s !== undefined) {
        add(s.title, s.url, s.note);
      }
    }
  }
  for (const section of sections) {
    for (const finding of section.findings) {
      for (const citation of finding.sources ?? []) {
        if (order.length >= MAX_SOURCES) break;
        add(citation.title, citation.url, undefined);
      }
    }
  }

  return order.map((key) => {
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
    .replace(/\?+\s*$/, "");
  const capped = cap(cleaned, MAX_HEADING_CHARS);
  return capped !== undefined && capped.length > 0 ? capped : undefined;
}

function titleFromPrompt(prompt: string): string {
  const cleaned = prompt
    .trim()
    .replace(/^(research|investigate|analyze|analyse|study|explore|report on|write a report on|deep dive on)\s+(into|on|about|the|a|an)?\s*/i, "")
    .replace(/\?+\s*$/, "");
  const firstLine = cleaned.split("\n")[0]!.trim();
  const capped = firstLine.length > 90 ? `${firstLine.slice(0, 87)}…` : firstLine;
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
  return sentence.length > 140 ? `${sentence.slice(0, 137)}…` : sentence;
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
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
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
