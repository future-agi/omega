// The part of JSON Schema an input form can show: one concern, pure. An entry's declared `inputSchema` becomes
// a tree of fields (text, number, boolean, a choice from an enum, an object of fields, a list of items), or,
// when it uses something a form cannot show faithfully (`oneOf`, `$ref`, a type list, ...), the reason it
// cannot, and the page edits the input as JSON instead (LG-029). A run's input (`wholeInput`) keeps its form for one such
// field: a value that may also be null is its field, not required to be filled in, and any other field without a control is
// a small JSON box with the reason, so the other fields stay checked. Nothing about the schema is guessed.

import type { Json } from "../state/json-patch.js";

/** A text field whose declared maxLength is over this is a box of several lines (a note, a message), never one line. */
export const MULTILINE_OVER = 120;

interface FieldBase {
  /** JSON Pointer of the value this field fills (`/customer/name`, `/items/0/sku`). */
  readonly path: string;
  readonly title: string;
  readonly description: string | undefined;
  readonly default: Json | undefined;
  /** The schema takes null as well: a required field that is left empty is sent as null. */
  readonly nullable?: true;
}

/** What else a run's text must be: checked as the schema says it, before any request. */
export interface TextRules {
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
  readonly pattern?: string | undefined;
  readonly format?: string | undefined;
}

export type FormField =
  | (FieldBase & { readonly kind: "text"; /** Long text (a maxLength over 120): a box that keeps its lines. */ readonly multiline: boolean; readonly rules?: TextRules })
  | (FieldBase & { readonly kind: "number"; readonly integer: boolean; readonly minimum: number | undefined; readonly maximum: number | undefined })
  | (FieldBase & { readonly kind: "boolean" })
  | (FieldBase & { readonly kind: "choice"; readonly options: readonly Json[] })
  /** A value no control can show: written as JSON, with why ("uses oneOf"). */
  | (FieldBase & { readonly kind: "json"; readonly reason: string })
  | (FieldBase & { readonly kind: "object"; readonly properties: readonly FormProperty[]; readonly closed: boolean })
  | (FieldBase & {
    readonly kind: "list"; readonly item: FormField; readonly minItems: number | undefined; readonly maxItems: number | undefined;
  });

export interface FormProperty {
  readonly key: string;
  readonly required: boolean;
  readonly field: FormField;
}

export type FormSchema = { readonly ok: true; readonly field: FormField } | { readonly ok: false; readonly reason: string };

const UNSUPPORTED = ["oneOf", "anyOf", "allOf", "not", "if", "$ref", "patternProperties", "dependentSchemas", "prefixItems"] as const;
const MAX_DEPTH = 8;

/**
 * The form for a declared input schema, or why there is none. `wholeInput`: a run's input, whose form a single field never
 * takes away (the head of this file).
 */
export function formFromSchema(schema: unknown, wholeInput = false): FormSchema {
  try {
    const field = fieldFrom(schema, "", "Input", 0, wholeInput);
    if (field.kind === "json") return { ok: false, reason: field.reason };
    if (field.kind === "object" && field.properties.length === 0) return { ok: false, reason: "declares no fields" };
    return { ok: true, field };
  } catch (error) {
    return { ok: false, reason: error instanceof Unsupported ? error.message : "is not a JSON Schema the form can read" };
  }
}

class Unsupported extends Error {}

/** A field that may be left to JSON: the reason it has no control stays with it. */
function fieldOrJson(schema: unknown, path: string, fallbackTitle: string, depth: number, whole: boolean): FormField {
  try { return fieldFrom(schema, path, fallbackTitle, depth, whole); } catch (error) {
    if (!whole || !(error instanceof Unsupported)) throw error;
    const node = typeof schema === "object" && schema !== null && !Array.isArray(schema) ? schema as Record<string, unknown> : {};
    return { ...baseOf(node, path, fallbackTitle), kind: "json", reason: error.message, ...(takesNull(node) ? { nullable: true } : {}) };
  }
}

function baseOf(node: Record<string, unknown>, path: string, fallbackTitle: string): FieldBase {
  return {
    path,
    title: typeof node.title === "string" && node.title.trim() !== "" ? node.title : fallbackTitle,
    description: typeof node.description === "string" && node.description.trim() !== "" ? node.description : undefined,
    default: node.default === undefined ? undefined : node.default as Json
  };
}

const isNull = (part: unknown) => typeof part === "object" && part !== null && Object.keys(part).length === 1 && (part as { type?: unknown }).type === "null";
const partsOf = (node: Record<string, unknown>, key: "anyOf" | "oneOf"): readonly unknown[] => Array.isArray(node[key]) ? node[key] : [];
const takesNull = (node: Record<string, unknown>) => (Array.isArray(node.type) && node.type.includes("null")) || partsOf(node, "anyOf").some(isNull) || partsOf(node, "oneOf").some(isNull);

/** The schema without its null: `type: ["string", "null"]`, or an `anyOf` or `oneOf` of one schema and null; undefined for any other. */
function withoutNull(node: Record<string, unknown>): Record<string, unknown> | undefined {
  if (Array.isArray(node.type)) {
    const others = node.type.filter((type) => type !== "null");
    return others.length === 1 && others.length < node.type.length ? { ...node, type: others[0] } : undefined;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const parts = partsOf(node, key), other = parts.find((part) => !isNull(part));
    if (parts.length !== 2 || !parts.some(isNull) || typeof other !== "object" || other === null) continue;
    const { [key]: _parts, ...own } = node;
    // What stands beside the union (the title, the description, the default) names the field.
    return { ...other as Record<string, unknown>, ...own };
  }
  return undefined;
}

function fieldFrom(schema: unknown, path: string, fallbackTitle: string, depth: number, whole: boolean): FormField {
  if (depth > MAX_DEPTH) throw new Unsupported("nests deeper than the form shows");
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) throw new Unsupported("has a field without a schema");
  const node = schema as Record<string, unknown>;
  const filled = whole ? withoutNull(node) : undefined;
  if (filled !== undefined) return { ...fieldFrom(filled, path, fallbackTitle, depth, whole), nullable: true };
  const used = UNSUPPORTED.find((key) => node[key] !== undefined);
  if (used !== undefined) throw new Unsupported(`uses ${used}`);
  const base = baseOf(node, path, fallbackTitle);
  if (Array.isArray(node.enum)) {
    if (node.enum.length === 0) throw new Unsupported("has an empty enum");
    return { ...base, kind: "choice", options: node.enum as Json[] };
  }
  if (node.const !== undefined) return { ...base, kind: "choice", options: [node.const as Json] };
  const type = node.type ?? (node.properties !== undefined ? "object" : undefined);
  if (Array.isArray(type)) throw new Unsupported("allows more than one type in one field");
  switch (type) {
    case "string": {
      const rules = whole ? textRules(node) : undefined;
      return { ...base, kind: "text", multiline: (finite(node.maxLength) ?? 0) > MULTILINE_OVER, ...(rules === undefined ? {} : { rules }) };
    }
    case "number":
    case "integer":
      return { ...base, kind: "number", integer: type === "integer", minimum: finite(node.minimum), maximum: finite(node.maximum) };
    case "boolean": return { ...base, kind: "boolean" };
    case "object": return objectField(node, base, depth, whole);
    case "array": {
      if (typeof node.items !== "object" || node.items === null || Array.isArray(node.items)) throw new Unsupported("has a list without one item schema");
      const item = fieldOrJson(node.items, `${path}/0`, "Item", depth + 1, whole);
      return { ...base, kind: "list", item, minItems: count(node.minItems), maxItems: count(node.maxItems) };
    }
    default: throw new Unsupported(type === undefined ? "has a field without a type" : `has a field of type ${String(type)}`);
  }
}

/** The rules a text's schema declares, or undefined when it declares none. */
function textRules(node: Record<string, unknown>): TextRules | undefined {
  const rules: TextRules = {
    minLength: count(node.minLength), maxLength: count(node.maxLength),
    pattern: typeof node.pattern === "string" ? node.pattern : undefined, format: typeof node.format === "string" ? node.format : undefined
  };
  return Object.values(rules).some((rule) => rule !== undefined) ? rules : undefined;
}

function objectField(node: Record<string, unknown>, base: FieldBase, depth: number, whole: boolean): FormField {
  const properties = node.properties ?? {};
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) throw new Unsupported("has properties that are not an object");
  const required = new Set(Array.isArray(node.required) ? node.required.filter((key): key is string => typeof key === "string") : []);
  const extra = node.additionalProperties;
  if (typeof extra === "object" && extra !== null) throw new Unsupported("types its additional properties");
  const fields = Object.entries(properties as Record<string, unknown>).map(([key, child]) => ({
    key, required: required.has(key), field: fieldOrJson(child, `${base.path}/${pointerKey(key)}`, key, depth + 1, whole)
  }));
  return { ...base, kind: "object", properties: fields, closed: extra === false };
}

/** The field with every path re-rooted under `path` (list items are laid out once per item). */
export function atPath(field: FormField, path: string): FormField {
  switch (field.kind) {
    case "object":
      return {
        ...field, path,
        properties: field.properties.map((property) => ({ ...property, field: atPath(property.field, `${path}/${pointerKey(property.key)}`) }))
      };
    case "list": return { ...field, path, item: atPath(field.item, `${path}/0`) };
    default: return { ...field, path };
  }
}

const pointerKey = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");
const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
