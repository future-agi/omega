/**
 * Standard Schema (https://standardschema.dev) support for structured output, with no dependency on
 * any schema library: Zod, Valibot, ArkType and the others implement the same `~standard` property.
 *
 * The interfaces below restate the Standard Schema v1 spec so a library's schema object is assignable
 * to them as it is.
 */

import type { JsonObject, JsonValue } from "./types.js";

/** One problem a Standard Schema found, with the path to the value it is about. */
export interface OmegaStandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

/** What a Standard Schema's `validate` returns: the (possibly transformed) value, or the issues. */
export type OmegaStandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<OmegaStandardSchemaIssue> };

/** The `~standard` property of a Standard Schema v1 object. */
export interface OmegaStandardSchemaProps<Input = unknown, Output = Input> {
  readonly version: 1;
  /** The library that made the schema, such as `"zod"` or `"valibot"`. */
  readonly vendor: string;
  readonly validate: (value: unknown) => OmegaStandardSchemaResult<Output> | Promise<OmegaStandardSchemaResult<Output>>;
  readonly types?: { readonly input: Input; readonly output: Output } | undefined;
}

/**
 * A schema object from any library that implements Standard Schema v1, such as a Zod (3.24 and later),
 * Valibot (1.0 and later) or ArkType schema. `runJson` checks the reply with its `validate` and returns
 * the value it produces.
 */
export interface OmegaStandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": OmegaStandardSchemaProps<Input, Output>;
}

/** The output type of a Standard Schema: what `runJson` returns as `value` for it. */
export type OmegaStandardSchemaOutput<TSchema extends OmegaStandardSchemaV1> =
  NonNullable<TSchema["~standard"]["types"]>["output"];

/** Whether `value` carries a Standard Schema v1 `~standard` property. */
export function isStandardSchema(value: unknown): value is OmegaStandardSchemaV1 {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
  const props = (value as { readonly "~standard"?: unknown })["~standard"];
  return typeof props === "object" && props !== null &&
    (props as { readonly version?: unknown }).version === 1 &&
    typeof (props as { readonly validate?: unknown }).validate === "function";
}

/**
 * The JSON Schema for a Standard Schema, from the first source that gives one:
 * 1. `explicit`, the schema you pass (for Zod, `z.toJSONSchema(schema)`);
 * 2. the library's Standard JSON Schema support, `~standard.jsonSchema.output({ target: "draft-2020-12" })`,
 *    or its `input` side when the output side throws (Zod 4 does for a `.transform()`);
 * 3. a `toJSONSchema()` or `toJsonSchema()` method on the schema object.
 *
 * Throws a `TypeError` naming the fix, with the library's own error when it threw one, when none gives a
 * JSON object. A top-level `$schema` is removed.
 */
export function jsonSchemaForStandardSchema(schema: OmegaStandardSchemaV1, explicit?: JsonObject): JsonObject {
  const errors: string[] = [];
  const derived = explicit ?? standardJsonSchema(schema, errors) ?? methodJsonSchema(schema, errors);
  if (derived === undefined) {
    const vendor = schema["~standard"].vendor;
    throw new TypeError(
      `Cannot derive a JSON Schema from this ${vendor} schema` + (errors[0] !== undefined ? ` (${vendor}: ${errors[0]})` : "") +
      ": the model needs one to see the output contract. Pass it yourself with structuredOutput(schema, { jsonSchema })" +
      (vendor === "zod" ? ', for example jsonSchema: z.toJSONSchema(schema), or z.toJSONSchema(schema, { io: "input" }) for a schema with a .transform().' : ".")
    );
  }
  if (!("$schema" in derived)) return derived;
  const { $schema: _dialect, ...rest } = derived;
  return rest;
}

/**
 * Runs the Standard Schema's `validate` on the reply's JSON. Returns its value, or one error per issue
 * as `<path>: <message>` (`$` for the root, `$.lines[0].sku` for a nested value).
 */
export async function validateWithStandardSchema(
  schema: OmegaStandardSchemaV1,
  value: JsonValue
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly errors: readonly string[] }> {
  const result = await schema["~standard"].validate(value);
  if (result.issues === undefined) return { ok: true, value: result.value };
  const errors = result.issues.map((issue) => `${issuePath(issue.path)}: ${issue.message}`);
  return { ok: false, errors: errors.length > 0 ? errors : ["$: the schema refused the value"] };
}

function issuePath(path: OmegaStandardSchemaIssue["path"]): string {
  let text = "$";
  for (const segment of path ?? []) {
    const key = typeof segment === "object" && segment !== null ? segment.key : segment;
    if (typeof key === "number") text += `[${key}]`;
    else if (typeof key === "string" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) text += `.${key}`;
    else text += `[${JSON.stringify(String(key))}]`;
  }
  return text;
}

/**
 * The output side of the library's Standard JSON Schema support, else its input side: the output side
 * keeps `additionalProperties: false` (which the native formats need), and the input side still
 * describes the reply when the output cannot be written as JSON Schema, such as a Zod `.transform()`.
 */
function standardJsonSchema(schema: OmegaStandardSchemaV1, errors: string[]): JsonObject | undefined {
  const jsonSchema = (schema["~standard"] as { readonly jsonSchema?: { readonly output?: unknown; readonly input?: unknown } }).jsonSchema;
  for (const side of [jsonSchema?.output, jsonSchema?.input]) {
    if (typeof side !== "function") continue;
    const derived = jsonObjectOrUndefined(() => (side as (options: { target: string }) => unknown)({ target: "draft-2020-12" }), errors);
    if (derived !== undefined) return derived;
  }
  return undefined;
}

function methodJsonSchema(schema: OmegaStandardSchemaV1, errors: string[]): JsonObject | undefined {
  const methods = schema as { readonly toJSONSchema?: unknown; readonly toJsonSchema?: unknown };
  for (const name of ["toJSONSchema", "toJsonSchema"] as const) {
    const method = methods[name];
    if (typeof method === "function") {
      const derived = jsonObjectOrUndefined(() => (method as () => unknown).call(schema), errors);
      if (derived !== undefined) return derived;
    }
  }
  return undefined;
}

/** The JSON object `produce` returns, or `undefined`; a thrown error's message is added to `errors`. */
function jsonObjectOrUndefined(produce: () => unknown, errors: string[]): JsonObject | undefined {
  try {
    const value = produce();
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (JSON.parse(JSON.stringify(value)) as JsonObject)
      : undefined;
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}
