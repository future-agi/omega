/**
 * @module docs-mcp/schema
 *
 * The JSON Schema subset the docs MCP server's tools use, and a validator for it. The server
 * checks every `tools/call` argument object against the tool's `inputSchema` before running the
 * tool, and the tests check every `structuredContent` against the tool's `outputSchema`, with this
 * one function. No dependency: the tools only use the keywords below, and `assertSupported` fails
 * a tool module that uses any other, so a schema can never promise a check that is not made.
 *
 * Keywords: type (a name or a list of names), properties, required, additionalProperties (false,
 * or a schema), items, enum, minLength, maxLength, minimum, maximum, minItems, maxItems, plus the
 * annotations description, title and default, which are not checked.
 */

const CHECKED = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems"
]);
const ANNOTATIONS = new Set(["description", "title", "default"]);

/** Throw when `schema` uses a keyword this validator does not check. `where` names it in the message. */
export function assertSupported(schema, where) {
  if (schema === true || schema === false) return;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) throw new Error(`${where}: a schema must be an object`);
  for (const key of Object.keys(schema)) {
    if (!CHECKED.has(key) && !ANNOTATIONS.has(key)) throw new Error(`${where}: the docs MCP schema subset has no \`${key}\``);
  }
  for (const [name, child] of Object.entries(schema.properties ?? {})) assertSupported(child, `${where}.${name}`);
  if (schema.items !== undefined) assertSupported(schema.items, `${where}[]`);
  if (typeof schema.additionalProperties === "object") assertSupported(schema.additionalProperties, `${where}.*`);
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value, type) {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
}

/**
 * Every way `value` breaks `schema`, as `path: problem` strings (empty when it conforms).
 *
 * @param {unknown} value
 * @param {object | boolean} schema
 * @param {string} [at]  the path shown in messages
 * @returns {string[]}
 */
export function validate(value, schema, at = "value") {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${at}: is not allowed`];
  const problems = [];
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) return [`${at}: must be ${types.join(" or ")}, got ${typeOf(value)}`];
  }
  if (schema.enum !== undefined && !schema.enum.some((option) => option === value)) {
    problems.push(`${at}: must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}`);
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) problems.push(`${at}: must be at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && length > schema.maxLength) problems.push(`${at}: must be at most ${schema.maxLength} characters (got ${length})`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at}: must be ${schema.minimum} or more`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${at}: must be ${schema.maximum} or less`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) problems.push(`${at}: must have at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) problems.push(`${at}: must have at most ${schema.maxItems} items`);
    if (schema.items !== undefined) value.forEach((item, index) => problems.push(...validate(item, schema.items, `${at}[${index}]`)));
  }
  if (typeOf(value) === "object") {
    for (const name of schema.required ?? []) if (!Object.hasOwn(value, name)) problems.push(`${at}.${name}: is required`);
    const properties = schema.properties ?? {};
    for (const [name, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) problems.push(...validate(child, properties[name], `${at}.${name}`));
      else if (schema.additionalProperties === false) problems.push(`${at}.${name}: is not a known field (known: ${Object.keys(properties).join(", ") || "none"})`);
      else if (typeof schema.additionalProperties === "object") problems.push(...validate(child, schema.additionalProperties, `${at}.${name}`));
    }
  }
  return problems;
}

/** Schema shorthands the tool modules share. */
export const S = {
  string: (description, extra = {}) => ({ type: "string", description, ...extra }),
  nullableString: (description) => ({ type: ["string", "null"], description }),
  integer: (description, extra = {}) => ({ type: "integer", description, ...extra }),
  boolean: (description) => ({ type: "boolean", description }),
  object: (properties, required = [], extra = {}) => ({ type: "object", properties, required, additionalProperties: false, ...extra }),
  array: (items, description, extra = {}) => ({ type: "array", items, description, ...extra })
};

/** The fields every tool result carries (spec A4.8): the build it was read from, and where to cite. */
export const PROVENANCE = {
  "doc-version": S.string("The commit the docs site was built from (`git rev-parse HEAD` at build time)."),
  canonical: S.nullableString("The URL to cite: absolute when the site was built with an absolute --base-url, else relative to the site root.")
};

/** An evidence class (spec 4.2), or null when the page declares none. */
export const EVIDENCE = { type: ["string", "null"], description: "The page's evidence class (ci, ci-replay, daemon, fake-live, unit, none), or null when it declares none." };
