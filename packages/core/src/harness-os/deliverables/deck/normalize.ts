/**
 * @module harness-os/deck/normalize
 *
 * Turn a loosely-shaped object (a model's JSON, or a caller-supplied draft) into a valid, well-formed,
 * deterministic {@link DeckSpec}. The model is capable but not schema-perfect, so this layer is the contract
 * boundary: it coerces types, drops junk, clamps sizes, fills required fields, re-ids slides positionally, and
 * guarantees the invariants the renderer relies on — a real cover, a real closing slide, no empty content.
 *
 * The output is deterministic given the same input object (no timestamps, no randomness), so a normalized spec
 * is stable to hash and content-address.
 */

import { capped, factsTitle, normalizeFacts } from "../facts.js";
import type {
  DeckBullet,
  DeckGenerationInput,
  DeckMetric,
  DeckRoadmapPhase,
  DeckSection,
  DeckSlide,
  DeckSlideLayout,
  DeckSpec,
  DeckSpecMetadata
} from "./types.js";
import { DECK_SPEC_VERSION } from "./types.js";
import { DEFAULT_DECK_PRESET, isDeckPalettePreset, resolveDeckTheme } from "./themes.js";

/** Clamp bounds for a generated deck — enough to be a real deck, capped so a slide wall stays presentable. */
export const MIN_DECK_SLIDES = 4;
export const MAX_DECK_SLIDES = 16;

const LAYOUTS: readonly DeckSlideLayout[] = [
  "title",
  "section",
  "statement",
  "bullets",
  "two-column",
  "metrics",
  "roadmap",
  "closing"
];

/** Options for {@link normalizeDeckSpec}: the originating input steers theme + carried metadata. */
export interface NormalizeDeckOptions {
  readonly input?: DeckGenerationInput;
  /** Generator identity to stamp into `metadata.generator` when the raw spec carries none. */
  readonly generator?: string;
}

/**
 * Normalize any object into a valid {@link DeckSpec}. Never throws for merely-messy input — it repairs. It
 * only produces a spec with a non-empty title and at least {@link MIN_DECK_SLIDES} slides (padding with a
 * cover/closing when the model under-delivered), so the renderer always has a real deck to lay out.
 */
export function normalizeDeckSpec(raw: unknown, options: NormalizeDeckOptions = {}): DeckSpec {
  const obj = isRecord(raw) ? raw : {};
  const input = options.input;

  const title: string =
    firstNonEmpty(str(obj.title), input?.prompt !== undefined ? titleFromPrompt(input.prompt) : undefined) ?? "Untitled deck";
  const subtitle = str(obj.subtitle) ?? str(obj.tagline);

  const preset = isDeckPalettePreset(obj.theme && isRecord(obj.theme) ? obj.theme.preset : undefined)
    ? ((obj.theme as Record<string, unknown>).preset as ReturnType<typeof presetOf>)
    : presetOf(input);
  const mode = resolveMode(obj, input);
  const theme = resolveDeckTheme(preset, mode);

  const rawSlides = Array.isArray(obj.slides) ? obj.slides : [];
  const cut: string[] = [];
  let slides = rawSlides.map((slide, index) => normalizeSlide(slide, index, cut)).filter((s): s is DeckSlide => s !== undefined);
  slides = enforceDeckShape(slides, title, subtitle);
  slides = clampSlides(slides, cut);
  // Positional, stable ids after all shape edits so the renderer + editor share one id space.
  slides = slides.map((slide, index) => ({ ...slide, id: `s${index + 1}` }));

  const metadata = buildMetadata(obj.metadata, input, options.generator);
  const facts = normalizeFacts(obj, input, cut);
  // The cover carries its own title, and that is the one people see.
  slides[0] = { ...slides[0]!, title: factsTitle(slides[0]!.title, facts) };

  return {
    version: DECK_SPEC_VERSION,
    title: factsTitle(title, facts),
    ...(subtitle !== undefined ? { subtitle } : {}),
    theme,
    slides,
    ...(metadata !== undefined ? { metadata } : {}),
    ...facts
  };
}

function normalizeSlide(raw: unknown, index: number, cut: string[]): DeckSlide | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const layout = coerceLayout(raw.layout, index);
  const title = firstNonEmpty(str(raw.title), str(raw.heading), layout === "title" ? undefined : `Slide ${index + 1}`);
  if (title === undefined) {
    return undefined;
  }
  const sections = normalizeSections(raw.sections ?? raw.columns ?? raw.body, raw.bullets, layout);
  const rawMetrics = raw.metrics ?? raw.stats ?? raw.kpis;
  const rawRoadmap = raw.roadmap ?? raw.phases ?? raw.timeline;
  // Only their own layout draws figures and phases. What another one gets is named as a whole, not up to the limit.
  const hidden = (what: string, count: number): void => {
    if (count > 0) cut.push(`${count} of ${count} ${what} on the slide "${title}" (its layout "${layout}" does not show them)`);
  };
  const metrics = capped(normalizeMetrics(rawMetrics), 4, `figures on the slide "${title}"`, layout === "metrics" ? cut : []);
  if (layout !== "metrics") hidden("figures", filledEntries(rawMetrics));
  const roadmap = capped(normalizeRoadmap(rawRoadmap), 6, `phases on the slide "${title}"`, layout === "roadmap" ? cut : []);
  if (layout !== "roadmap") hidden("phases", filledEntries(rawRoadmap));
  // The spec keeps every text column, but a slide draws two side by side, one as a list, and none beside figures.
  const listed = layout === "bullets" || layout === "closing" || (layout === "metrics" && metrics.length === 0) || (layout === "roadmap" && roadmap.length === 0);
  const drawn = layout === "two-column" ? 2 : listed ? 1 : 0;
  if (sections.length > drawn) {
    cut.push(`${sections.length - drawn} of ${sections.length} text columns of the slide "${title}"`);
  }

  const slide: DeckSlide = {
    id: `s${index + 1}`,
    layout,
    title,
    ...(str(raw.subtitle) !== undefined ? { subtitle: str(raw.subtitle)! } : {}),
    ...(str(raw.eyebrow ?? raw.kicker) !== undefined ? { eyebrow: str(raw.eyebrow ?? raw.kicker)! } : {}),
    ...(sections.length > 0 ? { sections } : {}),
    ...(metrics.length > 0 ? { metrics } : {}),
    ...(roadmap.length > 0 ? { roadmap } : {}),
    ...(str(raw.accent) !== undefined ? { accent: str(raw.accent)! } : {}),
    ...(str(raw.notes ?? raw.speakerNotes) !== undefined ? { notes: str(raw.notes ?? raw.speakerNotes)! } : {})
  };
  return slide;
}

function normalizeSections(rawSections: unknown, rawBullets: unknown, layout: DeckSlideLayout): DeckSection[] {
  const sections: DeckSection[] = [];
  if (Array.isArray(rawSections)) {
    for (const entry of rawSections) {
      const section = normalizeSection(entry);
      if (section !== undefined) {
        sections.push(section);
      }
    }
  }
  // A bare `bullets` array (no sections) becomes a single unheaded section.
  if (sections.length === 0 && Array.isArray(rawBullets)) {
    const bullets = normalizeBullets(rawBullets);
    if (bullets.length > 0) {
      sections.push({ bullets });
    }
  }
  // A two-column layout with a single section still renders; but if the model gave a flat bullet list for a
  // two-column slide, split it into two balanced columns so the layout isn't half-empty.
  if (layout === "two-column" && sections.length === 1 && sections[0]!.bullets.length >= 4 && sections[0]!.heading === undefined) {
    const bullets = sections[0]!.bullets;
    const mid = Math.ceil(bullets.length / 2);
    return [{ bullets: bullets.slice(0, mid) }, { bullets: bullets.slice(mid) }];
  }
  return sections;
}

function normalizeSection(raw: unknown): DeckSection | undefined {
  if (Array.isArray(raw)) {
    const bullets = normalizeBullets(raw);
    return bullets.length > 0 ? { bullets } : undefined;
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const bullets = normalizeBullets(raw.bullets ?? raw.points ?? raw.items);
  const heading = str(raw.heading ?? raw.title);
  if (bullets.length === 0 && heading === undefined) {
    return undefined;
  }
  return {
    ...(heading !== undefined ? { heading } : {}),
    bullets
  };
}

function normalizeBullets(raw: unknown): DeckBullet[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const bullets: DeckBullet[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text.length > 0) {
        bullets.push(parseInlineEmphasis(text));
      }
      continue;
    }
    if (isRecord(entry)) {
      const text = str(entry.text ?? entry.label ?? entry.content);
      if (text === undefined) {
        continue;
      }
      const bullet: DeckBullet = {
        text,
        ...(entry.bold === true ? { bold: true } : {}),
        ...(str(entry.emphasis ?? entry.lead) !== undefined ? { emphasis: str(entry.emphasis ?? entry.lead)! } : {})
      };
      bullets.push(bullet);
    }
  }
  return bullets;
}

/** Split a "Label: rest" bullet into an emphasis lead-in so the renderer can bold the label. */
function parseInlineEmphasis(text: string): DeckBullet {
  const match = /^([A-Z][A-Za-z0-9 /&+-]{1,26}):\s+(.+)$/.exec(text);
  if (match !== null) {
    return { emphasis: match[1]!.trim(), text: match[2]!.trim() };
  }
  return { text };
}

/** How many entries of a loose list hold a text or a number. */
function filledEntries(raw: unknown): number {
  const filled = (value: unknown): boolean => typeof value === "number" || str(value) !== undefined;
  return Array.isArray(raw) ? raw.filter((entry) => filled(entry) || (isRecord(entry) && Object.values(entry).some(filled))).length : 0;
}

function normalizeMetrics(raw: unknown): DeckMetric[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const metrics: DeckMetric[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const value = str(entry.value ?? entry.number ?? entry.stat);
    const label = str(entry.label ?? entry.caption ?? entry.name);
    if (value !== undefined && label !== undefined) {
      metrics.push({ value, label });
    }
  }
  return metrics;
}

function normalizeRoadmap(raw: unknown): DeckRoadmapPhase[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const phases: DeckRoadmapPhase[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const marker = str(entry.marker ?? entry.when ?? entry.phase ?? entry.time);
    const title = str(entry.title ?? entry.heading ?? entry.name);
    if (marker !== undefined && title !== undefined) {
      phases.push({
        marker,
        title,
        ...(str(entry.detail ?? entry.description) !== undefined ? { detail: str(entry.detail ?? entry.description)! } : {})
      });
    }
  }
  return phases;
}

/** Guarantee a cover-first, closing-last deck with no empty middle content slides. */
function enforceDeckShape(slides: readonly DeckSlide[], title: string, subtitle: string | undefined): DeckSlide[] {
  const out = slides.filter((slide) => hasRenderableContent(slide));
  if (out.length === 0 || out[0]!.layout !== "title") {
    out.unshift({
      id: "s1",
      layout: "title",
      title,
      ...(subtitle !== undefined ? { subtitle } : {})
    });
  }
  if (out.length < 2 || out[out.length - 1]!.layout !== "closing") {
    out.push({
      id: "closing",
      layout: "closing",
      title: "Thank you",
      ...(subtitle !== undefined ? { subtitle } : {})
    });
  }
  return out;
}

/** A slide is renderable if it is a structural layout (title/section/closing/statement) or carries body content. */
function hasRenderableContent(slide: DeckSlide): boolean {
  if (slide.layout === "title" || slide.layout === "section" || slide.layout === "closing" || slide.layout === "statement") {
    return slide.title.trim().length > 0;
  }
  const sectionBullets = (slide.sections ?? []).some((s) => s.bullets.length > 0 || (s.heading ?? "").length > 0);
  return sectionBullets || (slide.metrics ?? []).length > 0 || (slide.roadmap ?? []).length > 0;
}

function clampSlides(slides: readonly DeckSlide[], cut: string[]): DeckSlide[] {
  if (slides.length <= MAX_DECK_SLIDES) {
    // Pad up to the floor with a generic content slide only if we truly have too few (rare after shape enforce).
    if (slides.length >= MIN_DECK_SLIDES) {
      return [...slides];
    }
    const padded = [...slides];
    const closing = padded.pop()!; // keep closing last
    while (padded.length < MIN_DECK_SLIDES - 1) {
      padded.push({
        id: `pad${padded.length}`,
        layout: "statement",
        title: "In summary",
        subtitle: "Key takeaways from this deck."
      });
    }
    padded.push(closing);
    return padded;
  }
  // Too many: keep the cover, the closing, and the strongest middle slides up to the cap.
  const cover = slides[0]!;
  const closing = slides[slides.length - 1]!;
  const middle = capped(slides.slice(1, -1), MAX_DECK_SLIDES - 2, "slides", cut);
  return [cover, ...middle, closing];
}

function buildMetadata(
  rawMeta: unknown,
  input: DeckGenerationInput | undefined,
  generator: string | undefined
): DeckSpecMetadata | undefined {
  const meta = isRecord(rawMeta) ? rawMeta : {};
  const prompt = str(meta.prompt) ?? input?.prompt;
  const audience = str(meta.audience) ?? input?.audience;
  const gen = str(meta.generator) ?? generator;
  const result: DeckSpecMetadata = {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(audience !== undefined ? { audience } : {}),
    ...(gen !== undefined ? { generator: gen } : {})
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

function coerceLayout(raw: unknown, index: number): DeckSlideLayout {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase().replace(/[_\s]+/g, "-");
    const alias: Record<string, DeckSlideLayout> = {
      cover: "title",
      hero: "title",
      divider: "section",
      quote: "statement",
      big: "statement",
      list: "bullets",
      content: "bullets",
      columns: "two-column",
      "2-column": "two-column",
      split: "two-column",
      stats: "metrics",
      kpi: "metrics",
      kpis: "metrics",
      timeline: "roadmap",
      phases: "roadmap",
      cta: "closing",
      end: "closing",
      thanks: "closing"
    };
    if (LAYOUTS.includes(normalized as DeckSlideLayout)) {
      return normalized as DeckSlideLayout;
    }
    if (normalized in alias) {
      return alias[normalized]!;
    }
  }
  return index === 0 ? "title" : "bullets";
}

function presetOf(input: DeckGenerationInput | undefined): ReturnType<typeof presetFromStyle> {
  if (input?.preset !== undefined && isDeckPalettePreset(input.preset)) {
    return input.preset;
  }
  return presetFromStyle(input?.style);
}

function presetFromStyle(style: string | undefined): "editorial" | "minimal" | "bold" | "midnight" | "craft" | "future" {
  const s = (style ?? "").toLowerCase();
  if (s.includes("bold")) return "bold";
  if (s.includes("minimal") || s.includes("clean")) return "minimal";
  if (s.includes("editorial") || s.includes("elegant") || s.includes("magazine")) return "editorial";
  if (s.includes("craft") || s.includes("warm") || s.includes("earth")) return "craft";
  if (s.includes("future") || s.includes("tech") || s.includes("ai") || s.includes("playful")) return "future";
  return DEFAULT_DECK_PRESET;
}

function resolveMode(obj: Record<string, unknown>, input: DeckGenerationInput | undefined): "dark" | "light" | undefined {
  const themeMode = isRecord(obj.theme) ? str(obj.theme.mode) : undefined;
  const candidate = input?.mode ?? themeMode ?? str(obj.mode);
  return candidate === "dark" || candidate === "light" ? candidate : undefined;
}

function titleFromPrompt(prompt: string): string {
  const cleaned = prompt.trim().replace(/^create (a|an) (presentation|deck|slides?)(:|\s|about|for)?\s*/i, "");
  const firstLine = cleaned.split("\n")[0]!.trim();
  const capped = firstLine.length > 90 ? `${textStart(firstLine, 87)}…` : firstLine;
  return capped.length > 0 ? capped.charAt(0).toUpperCase() + capped.slice(1) : "Untitled deck";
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
