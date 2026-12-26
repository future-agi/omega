import { type JsonObject, type JsonValue, validateAgainstSchema } from "@omega/core";

export type OutputJsonSchema = Record<string, unknown> | boolean;

/**
 * Core's validator does the checking, but it skips what it does not know. The compile step below hands it only keywords
 * it checks, and names every constraint that is left out, so that the launch can say so. Such a schema is still used:
 * 1.9 used it too, without a word. `unchecked` also has the places where no value can pass, such as a `$ref` to nothing.
 */
export interface CompiledOutputSchema {
  readonly schema: JsonObject;
  readonly unchecked: readonly string[];
}

type Shape =
  | "any"
  | "array"
  | "boolean"
  | "count"
  | "name-map"
  | "names"
  | "number"
  | "number-or-boolean"
  | "pattern"
  | "positive-number"
  | "schema"
  | "schema-list"
  | "schema-map"
  | "types";

const CHECKED_KEYWORDS: ReadonlyMap<string, Shape> = new Map<string, Shape>([
  ["type", "types"],
  ["const", "any"],
  ["enum", "array"],
  ["properties", "schema-map"],
  ["patternProperties", "schema-map"],
  ["additionalProperties", "schema"],
  ["propertyNames", "schema"],
  ["required", "names"],
  ["dependentRequired", "name-map"],
  ["dependentSchemas", "schema-map"],
  ["minProperties", "count"],
  ["maxProperties", "count"],
  ["items", "schema"],
  ["prefixItems", "schema-list"],
  ["contains", "schema"],
  ["minContains", "count"],
  ["maxContains", "count"],
  ["minItems", "count"],
  ["maxItems", "count"],
  ["uniqueItems", "boolean"],
  ["minLength", "count"],
  ["maxLength", "count"],
  ["pattern", "pattern"],
  ["minimum", "number"],
  ["maximum", "number"],
  ["exclusiveMinimum", "number-or-boolean"],
  ["exclusiveMaximum", "number-or-boolean"],
  ["multipleOf", "positive-number"],
  ["allOf", "schema-list"],
  ["anyOf", "schema-list"],
  ["oneOf", "schema-list"],
  ["not", "schema"],
  ["if", "schema"],
  ["then", "schema"],
  ["else", "schema"],
]);

/** Constraints from the JSON Schema drafts that nothing here checks, each with what to write instead. */
const UNCHECKED_KEYWORDS: ReadonlyMap<string, string> = new Map([
  ["unevaluatedProperties", "use additionalProperties"],
  ["unevaluatedItems", "use items after prefixItems"],
  ["additionalItems", "use prefixItems with items"],
  ["dependencies", "use dependentRequired or dependentSchemas"],
  ["$dynamicRef", "use $ref"],
  ["$recursiveRef", "use $ref"],
  ["extends", "use allOf"],
  ["disallow", "use not"],
  ["divisibleBy", "use multipleOf"],
]);

const TYPES: ReadonlySet<string> = new Set([
  ...["string", "number", "integer", "boolean", "array", "object", "null"],
]);
/** The formats core checks. JSON Schema treats any other `format` as a note, not a constraint. */
const CHECKED_FORMATS: ReadonlySet<string> = new Set([
  ...["date-time", "date", "time", "email", "uri", "uuid", "ipv4", "ipv6", "hostname"],
]);
const MAX_SCHEMA_DEPTH = 256;

/** No value passes. */
const NOTHING: JsonObject = { not: {} };

/** `leftOut` names a keyword to pass over, which tells whether an error comes from it. */
export function compileOutputSchema(
  root: OutputJsonSchema,
  leftOut?: string,
): CompiledOutputSchema {
  const targets = new Map<string, string>();
  const definitions: JsonObject = Object.create(null);
  const unchecked: string[] = [];

  const compileRef = (ref: string, at: string): string | undefined => {
    if (ref === "#") return ref;
    const known = targets.get(ref);
    if (known !== undefined) return known;
    const target = localRefTarget(root, ref);
    if (typeof target !== "boolean" && !isObject(target)) {
      unchecked.push(
        `$ref ${JSON.stringify(ref)} at ${at} names no schema in this file, so no value passes there`,
      );
      return undefined;
    }
    const name = `ref${targets.size}`;
    const compiledRef = `#/$defs/${name}`;
    // Recorded before the target compiles, so a schema that refers to itself ends here.
    targets.set(ref, compiledRef);
    definitions[name] = compile(target, ref, 0);
    return compiledRef;
  };

  const compile = (schema: OutputJsonSchema, at: string, depth: number): JsonObject => {
    if (schema === true) return {};
    if (schema === false) return NOTHING;
    if (depth > MAX_SCHEMA_DEPTH) {
      unchecked.push(`${at} is nested too deep, so no value passes there`);
      return NOTHING;
    }
    const compiled: JsonObject = Object.create(null);
    /** What must hold beside the keywords of the schema itself. */
    const also: JsonObject[] = [];
    for (const [keyword, value] of Object.entries(schema)) {
      if (keyword === leftOut) continue;
      const instead = UNCHECKED_KEYWORDS.get(keyword);
      if (instead !== undefined) {
        unchecked.push(`${keyword} at ${at} (${instead})`);
      } else if (keyword === "$ref" && typeof value === "string") {
        const ref = compileRef(value, at);
        if (ref === undefined) also.push(NOTHING);
        else compiled[keyword] = ref;
      } else if (keyword === "format" && typeof value === "string") {
        if (CHECKED_FORMATS.has(value)) compiled[keyword] = value;
      } else if (keyword === "items" && Array.isArray(value)) {
        unchecked.push(`a list of items at ${at} (use prefixItems)`);
      } else if (keyword === "$ref" || keyword === "format") {
        unchecked.push(malformed(keyword, at));
      } else {
        const shape = CHECKED_KEYWORDS.get(keyword);
        // Anything else is a note to the reader (title, description, x-...), which JSON Schema never enforces.
        if (shape === undefined) continue;
        const checked = compileValue(shape, keyword, value, at, depth, also);
        if (checked !== undefined) compiled[keyword] = checked;
      }
    }
    if (also.length === 0) return compiled;
    const all = compiled.allOf;
    return { ...compiled, allOf: [...(Array.isArray(all) ? all : []), ...also] };
  };

  /** The value to check for `keyword`, or undefined when it says nothing that can be checked. */
  const compileValue = (
    shape: Shape,
    keyword: string,
    value: unknown,
    at: string,
    depth: number,
    also: JsonObject[],
  ): JsonValue | undefined => {
    const inside = `${at}/${keyword}`;
    const inner = (entry: unknown, place: string): JsonObject | undefined => {
      if (typeof entry === "boolean" || isObject(entry)) return compile(entry, place, depth + 1);
      unchecked.push(`${place} is not a schema`);
      return undefined;
    };
    if (shape === "schema") {
      if (keyword === "additionalProperties" && value === false) return false;
      return inner(value, inside);
    }
    if (shape === "schema-list" && Array.isArray(value)) {
      const list = value.flatMap((entry, index) => inner(entry, `${inside}/${index}`) ?? []);
      if (list.length > 0) return list;
      if (keyword !== "anyOf" && keyword !== "oneOf") return undefined;
      unchecked.push(`${keyword} at ${at} lists no schema, so no value passes there`);
      also.push(NOTHING);
      return undefined;
    }
    if (shape === "schema-map" && isObject(value)) {
      const compiled: JsonObject = Object.create(null);
      for (const [name, entry] of Object.entries(value)) {
        if (keyword === "patternProperties" && !compiles(name)) {
          unchecked.push(badPattern(name, inside));
          continue;
        }
        const checked = inner(entry, `${inside}/${pointerToken(name)}`);
        if (checked !== undefined) compiled[name] = checked;
      }
      return compiled;
    }
    if (shape === "pattern" && typeof value === "string" && !compiles(value)) {
      unchecked.push(`${badPattern(value, at)}, so no text passes there`);
      also.push({ not: { type: "string" } });
      return undefined;
    }
    if (shape === "types") return compileTypes(value, at, also);
    if (shape === "names" && Array.isArray(value) && !isStringList(value)) {
      unchecked.push(malformed(keyword, at));
      return value.filter((entry) => typeof entry === "string");
    }
    if (shape.startsWith("schema-") || !hasShape(shape, value)) {
      unchecked.push(malformed(keyword, at));
      return undefined;
    }
    return value as JsonValue;
  };

  const compileTypes = (value: unknown, at: string, also: JsonObject[]): JsonValue | undefined => {
    const types = Array.isArray(value) ? value : [value];
    const known = types.filter((type) => typeof type === "string" && TYPES.has(type));
    if (known.length === types.length && known.length > 0) return value as JsonValue;
    const named = types.some((type) => typeof type === "string") || Array.isArray(value);
    if (!named) {
      unchecked.push(malformed("type", at));
      return undefined;
    }
    if (known.length > 0) {
      unchecked.push(`a type at ${at} that JSON Schema does not have`);
      return known;
    }
    unchecked.push(`type at ${at} names no type of JSON Schema, so no value passes there`);
    also.push(NOTHING);
    return undefined;
  };

  const schema = compile(root, "#", 0);
  return { schema: { ...schema, $defs: definitions }, unchecked: [...new Set(unchecked)] };
}

/** Every way `value` breaks `schema`; empty when it conforms. A check that cannot finish is an error, not a pass. */
export function outputSchemaErrors(value: unknown, schema: OutputJsonSchema): readonly string[] {
  return findErrors(value, schema).map(({ place, message }) => `${place}: ${message}`);
}

/** The keywords 1.9 passed over that are checked now. */
const CHECKED_SINCE_1X = [
  ...["uniqueItems", "contains", "minContains", "maxContains", "prefixItems", "format"],
  ...["patternProperties", "propertyNames", "dependentRequired", "dependentSchemas"],
  ...["then", "else", "exclusiveMinimum", "exclusiveMaximum"],
];

/** The same errors, each with the newly checked keyword it comes from: `uniqueItems at $/failing (must have ...)`. */
export function namedSchemaErrors(value: unknown, schema: OutputJsonSchema): readonly string[] {
  const text = JSON.stringify(schema);
  const rest = CHECKED_SINCE_1X.filter((keyword) => text.includes(`"${keyword}"`)).map(
    (keyword) => ({ keyword, left: new Set(findErrors(value, schema, keyword).map(keyOf)) }),
  );
  return findErrors(value, schema).map((error) => {
    const from = rest.find(({ left }) => !left.has(keyOf(error)))?.keyword;
    const { place, message } = error;
    return from === undefined ? `${place}: ${message}` : `${from} at ${place} (${message})`;
  });
}

interface FoundError {
  readonly place: string;
  readonly message: string;
}
const keyOf = ({ place, message }: FoundError): string => `${place}\n${message}`;

function findErrors(
  value: unknown,
  schema: OutputJsonSchema,
  leftOut?: string,
): readonly FoundError[] {
  try {
    return validateAgainstSchema(value, compileOutputSchema(schema, leftOut).schema).errors.map(
      ({ path, message }) => ({ place: `$${path}`, message }),
    );
  } catch (err) {
    if (err instanceof RangeError) return [{ place: "$", message: "nested too deep to check" }];
    throw err;
  }
}

function malformed(keyword: string, at: string): string {
  return `${keyword} at ${at}, whose value is not valid`;
}

function badPattern(pattern: string, at: string): string {
  return `the pattern ${JSON.stringify(pattern)} at ${at}, which is not a valid regular expression`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function hasShape(shape: Shape, value: unknown): boolean {
  switch (shape) {
    case "array":
      return Array.isArray(value);
    case "boolean":
      return typeof value === "boolean";
    case "count":
      return typeof value === "number" && Number.isInteger(value) && value >= 0;
    case "name-map":
      return isObject(value) && Object.values(value).every(isStringList);
    case "names":
      return isStringList(value);
    case "number":
      return typeof value === "number";
    case "number-or-boolean":
      return typeof value === "number" || typeof value === "boolean";
    case "pattern":
      return typeof value === "string";
    case "positive-number":
      return typeof value === "number" && value > 0;
    default:
      return true;
  }
}

function compiles(pattern: string): boolean {
  return ["u", ""].some((flags) => {
    try {
      new RegExp(pattern, flags);
      return true;
    } catch {
      return false;
    }
  });
}

function pointerToken(name: string): string {
  return name.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** What a `#/` JSON pointer names in `root`, or undefined for a remote, anchor or broken reference. */
function localRefTarget(root: OutputJsonSchema, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const encoded of ref.slice(2).split("/")) {
    let token: string;
    try {
      token = decodeURIComponent(encoded).replaceAll("~1", "/").replaceAll("~0", "~");
    } catch {
      return undefined;
    }
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, token)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[token];
  }
  return current;
}
