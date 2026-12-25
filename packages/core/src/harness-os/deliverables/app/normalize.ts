/**
 * @module harness-os/deliverables/app/normalize
 *
 * `normalizeAppSpec` — repair ANY loose object (a model response, a hand-authored draft) into a valid,
 * deterministic {@link AppSpec}. This is the safety net that lets the generation prompt optimize for a
 * genuinely useful data model rather than perfect schema compliance: whatever shape comes back, the
 * normalizer coerces it into a well-formed app — safe field keys, honest field types, and at least one
 * usable field — and NEVER throws.
 *
 * Determinism is load-bearing: no timestamps, no random ids. The same loose input always yields the same
 * spec, so the content-addressed artifact id is stable and the rendered app is reproducible.
 */

import { capped, factsTitle, normalizeFacts, type DeliverableFactsInput } from "../facts.js";
import type { AppField, AppFieldType, AppSpec } from "./types.js";

/** Bounds that keep a spec sane no matter how exuberant the model gets. */
export const MAX_APP_FIELDS = 12;
export const MAX_SELECT_OPTIONS = 12;

const FIELD_TYPES: readonly AppFieldType[] = ["text", "textarea", "number", "date", "checkbox", "select"];

/** Extra context threaded through normalization (caller appearance hints used as theme fallbacks). */
export interface NormalizeAppContext {
  readonly input?: { readonly prompt?: string; readonly mode?: "light" | "dark"; readonly accent?: string } & DeliverableFactsInput;
}

/** Repair a loose object into a valid {@link AppSpec}. Never throws — always returns a usable app. */
export function normalizeAppSpec(raw: unknown, ctx: NormalizeAppContext = {}): AppSpec {
  const obj = isRecord(raw) ? raw : {};
  const title = clamp(firstNonEmpty(str(obj.title), str(obj.name)) ?? "Untitled App", 120);
  const tagline = optClamp(str(obj.tagline) ?? str(obj.subtitle), 200);
  const theme = normalizeTheme(obj.theme, ctx.input);
  const entityRaw = isRecord(obj.entity) ? obj.entity : {};

  const singular = clamp(firstNonEmpty(str(entityRaw.singular), str(entityRaw.name)) ?? "Item", 60);
  const plural = clamp(firstNonEmpty(str(entityRaw.plural)) ?? `${singular}s`, 60);
  const cut: string[] = [];
  const fields = normalizeFields(entityRaw.fields, cut);
  const facts = normalizeFacts(obj, ctx.input, cut);

  return {
    title: factsTitle(title, facts),
    ...(tagline !== undefined ? { tagline } : {}),
    ...(theme !== undefined ? { theme } : {}),
    entity: { singular, plural, fields },
    ...facts
  };
}

// --- theme ------------------------------------------------------------------

function normalizeTheme(themeRaw: unknown, input: NormalizeAppContext["input"]): AppSpec["theme"] {
  const theme = isRecord(themeRaw) ? themeRaw : {};
  const accent = normalizeAccent(str(theme.accent)) ?? normalizeAccent(input?.accent);
  const mode = theme.mode === "dark" || theme.mode === "light" ? theme.mode : input?.mode;
  if (accent === undefined && mode === undefined) return undefined;
  return { ...(accent !== undefined ? { accent } : {}), ...(mode !== undefined ? { mode } : {}) };
}

/**
 * Clamp an accent to a value that is safe to interpolate into the stylesheet: a hex color or a plain CSS
 * color name. Anything else (functional notation, expressions) is dropped — the renderer escapes markup,
 * but a rejected accent simply falls back to the default rather than smuggling CSS.
 */
function normalizeAccent(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  if (/^[a-zA-Z]{3,20}$/.test(trimmed)) return trimmed.toLowerCase();
  return undefined;
}

// --- fields -----------------------------------------------------------------

function normalizeFields(fieldsRaw: unknown, cut: string[]): AppField[] {
  const source = Array.isArray(fieldsRaw) ? capped(fieldsRaw, MAX_APP_FIELDS, "fields", cut) : [];
  const used = new Set<string>();
  const fields: AppField[] = [];
  for (const [index, item] of source.entries()) {
    const rec = isRecord(item) ? item : {};
    const label = clamp(
      firstNonEmpty(str(rec.label), str(rec.title), str(rec.name)) ?? `Field ${index + 1}`,
      80
    );
    const name = uniqueName(slugFieldName(str(rec.name) ?? label) || `field_${index + 1}`, used);
    let type = isAppFieldType(rec.type) ? rec.type : "text";
    let options: readonly string[] | undefined;
    if (type === "select") {
      options = capped(normalizeOptions(rec.options), MAX_SELECT_OPTIONS, `choices of "${label}"`, cut);
      if (options.length === 0) {
        // A select with no choices is a dead control — degrade honestly to a free-text field.
        type = "text";
        options = undefined;
      }
    }
    fields.push({
      name,
      label,
      type,
      ...(options !== undefined ? { options } : {}),
      ...(rec.required === true ? { required: true } : {}),
      ...(typeof rec.inList === "boolean" ? { inList: rec.inList } : {})
    });
  }
  if (fields.length === 0) {
    // An app with no fields cannot record anything — synthesize the minimal usable model.
    return [{ name: "title", label: "Title", type: "text", required: true }];
  }
  return fields;
}

function normalizeOptions(optionsRaw: unknown): readonly string[] {
  if (!Array.isArray(optionsRaw)) return [];
  const seen = new Set<string>();
  const options: string[] = [];
  for (const item of optionsRaw) {
    // Models drift: a numeric/boolean choice is coerced to its label text rather than dropped.
    const value = str(item) ?? (typeof item === "number" || typeof item === "boolean" ? String(item) : undefined);
    if (value === undefined) continue;
    const trimmed = clamp(value, 40);
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    options.push(trimmed);
  }
  return options;
}

/** A storage-safe field key: lowercase a-z0-9_, never empty, never leading with a digit. */
function slugFieldName(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return /^[0-9]/.test(slug) ? `f_${slug}` : slug;
}

/** Dedupe a field key within one entity (a second "status" becomes "status_2"). */
function uniqueName(base: string, used: Set<string>): string {
  let candidate = base;
  for (let suffix = 2; used.has(candidate); suffix += 1) {
    candidate = `${base}_${suffix}`;
  }
  used.add(candidate);
  return candidate;
}

function isAppFieldType(value: unknown): value is AppFieldType {
  return typeof value === "string" && (FIELD_TYPES as readonly string[]).includes(value);
}

// --- small coercion helpers ---------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined);
}

function clamp(value: string, max: number): string {
  return value.length > max ? textStart(value, max) : value;
}

function optClamp(value: string | undefined, max: number): string | undefined {
  return value === undefined ? undefined : clamp(value, max);
}
import { textStart } from "../../../society-text-cut.js";
