// The part of JSON Schema an input form can show: one concern, pure. An entry's declared `inputSchema` becomes
// a tree of fields (text, number, boolean, a choice from an enum, an object of fields, a list of items), or,
// when it uses something a form cannot show faithfully (`oneOf`, `$ref`, a type list, ...), the reason it
// cannot, and the page edits the input as JSON instead (LG-029). Nothing about the schema is guessed.

import type { Json } from "../state/json-patch.js";

/** A text field whose declared maxLength is over this is a box of several lines (a note, a message), never one line. */
export const MULTILINE_OVER = 120;

interface FieldBase {
  /** JSON Pointer of the value this field fills (`/customer/name`, `/items/0/sku`). */
  readonly path: string;
  readonly title: string;
  readonly description: string | undefined;
  readonly default: Json | undefined;
}

export type FormField =
  | (FieldBase & { readonly kind: "text"; /** Long text (a maxLength over 120): a box that keeps its lines. */ readonly multiline: boolean })
  | (FieldBase & { readonly kind: "number"; readonly integer: boolean; readonly minimum: number | undefined; readonly maximum: number | undefined })
  | (FieldBase & { readonly kind: "boolean" })
  | (FieldBase & { readonly kind: "choice"; readonly options: readonly Json[] })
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

/** The form for a declared input schema, or why there is none. */
export function formFromSchema(schema: unknown): FormSchema {
  try {
    const field = fieldFrom(schema, "", "Input", 0);
    if (field.kind === "object" && field.properties.length === 0) return { ok: false, reason: "declares no fields" };
    return { ok: true, field };
  } catch (error) {
    return { ok: false, reason: error instanceof Unsupported ? error.message : "is not a JSON Schema the form can read" };
  }
}

class Unsupported extends Error {}

function fieldFrom(schema: unknown, path: string, fallbackTitle: string, depth: number): FormField {
  if (depth > MAX_DEPTH) throw new Unsupported("nests deeper than the form shows");
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) throw new Unsupported("has a field without a schema");
  const node = schema as Record<string, unknown>;
  const used = UNSUPPORTED.find((key) => node[key] !== undefined);
  if (used !== undefined) throw new Unsupported(`uses ${used}`);
  const base: FieldBase = {
    path,
    title: typeof node.title === "string" && node.title.trim() !== "" ? node.title : fallbackTitle,
    description: typeof node.description === "string" && node.description.trim() !== "" ? node.description : undefined,
    default: node.default === undefined ? undefined : node.default as Json
  };
  if (Array.isArray(node.enum)) {
    if (node.enum.length === 0) throw new Unsupported("has an empty enum");
    return { ...base, kind: "choice", options: node.enum as Json[] };
  }
  if (node.const !== undefined) return { ...base, kind: "choice", options: [node.const as Json] };
  const type = node.type ?? (node.properties !== undefined ? "object" : undefined);
  if (Array.isArray(type)) throw new Unsupported("allows more than one type in one field");
  switch (type) {
    case "string": return { ...base, kind: "text", multiline: (finite(node.maxLength) ?? 0) > MULTILINE_OVER };
    case "number":
    case "integer":
      return { ...base, kind: "number", integer: type === "integer", minimum: finite(node.minimum), maximum: finite(node.maximum) };
    case "boolean": return { ...base, kind: "boolean" };
    case "object": return objectField(node, base, depth);
    case "array": {
      if (typeof node.items !== "object" || node.items === null || Array.isArray(node.items)) throw new Unsupported("has a list without one item schema");
      const item = fieldFrom(node.items, `${path}/0`, "Item", depth + 1);
      return { ...base, kind: "list", item, minItems: count(node.minItems), maxItems: count(node.maxItems) };
    }
    default: throw new Unsupported(type === undefined ? "has a field without a type" : `has a field of type ${String(type)}`);
  }
}

function objectField(node: Record<string, unknown>, base: FieldBase, depth: number): FormField {
  const properties = node.properties ?? {};
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) throw new Unsupported("has properties that are not an object");
  const required = new Set(Array.isArray(node.required) ? node.required.filter((key): key is string => typeof key === "string") : []);
  const extra = node.additionalProperties;
  if (typeof extra === "object" && extra !== null) throw new Unsupported("types its additional properties");
  const fields = Object.entries(properties as Record<string, unknown>).map(([key, child]) => ({
    key, required: required.has(key), field: fieldFrom(child, `${base.path}/${pointerKey(key)}`, key, depth + 1)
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
