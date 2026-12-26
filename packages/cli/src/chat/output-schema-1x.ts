/**
 * What release 1.9 checks of `--output-schema`, word for word. It decides whether an answer ends the chat with exit code 2
 * all through 1.x, so a script gets the same status for the same answer. output-schema.ts checks more, and what only that
 * finds is reported, not refused.
 */
import { ownField as own } from "../own-fields.js";
import type { OutputJsonSchema } from "./output-schema.js";

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a as Record<string, unknown>);
    const keysB = Object.keys(b as Record<string, unknown>);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(b, k)) return false;
      if (!deepEqualJson(own(a, k), own(b, k))) return false;
    }
    return true;
  }
  return false;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return false;
  }
}

function resolveLocalRef(root: OutputJsonSchema, ref: string): OutputJsonSchema | undefined {
  if (!ref.startsWith("#/")) return undefined;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cursor: unknown = root;
  for (const part of parts) {
    if (cursor === null || typeof cursor !== "object" || !Object.hasOwn(cursor, part))
      return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (
    typeof cursor === "boolean" ||
    (cursor !== null && typeof cursor === "object" && !Array.isArray(cursor))
  ) {
    return cursor as OutputJsonSchema;
  }
  return undefined;
}

function validateNode(
  value: unknown,
  schema: OutputJsonSchema,
  root: OutputJsonSchema,
  pointer: string,
  errors: string[],
  depth: number,
): void {
  if (depth > 64) {
    errors.push(`${pointer}: schema validation exceeded max nesting depth`);
    return;
  }
  if (typeof schema === "boolean") {
    if (!schema) errors.push(`${pointer}: value rejected by false schema`);
    return;
  }

  const ref = own(schema, "$ref");
  if (typeof ref === "string") {
    const resolved = resolveLocalRef(root, ref);
    if (resolved === undefined) {
      errors.push(`${pointer}: unresolved $ref ${JSON.stringify(ref)}`);
      return;
    }
    validateNode(value, resolved, root, pointer, errors, depth + 1);
  }

  const typeDecl = own(schema, "type");
  if (typeof typeDecl === "string") {
    if (!matchesJsonType(value, typeDecl)) {
      errors.push(`${pointer}: expected type ${typeDecl}`);
      return;
    }
  } else if (Array.isArray(typeDecl)) {
    const allowed = typeDecl.filter((t): t is string => typeof t === "string");
    if (!allowed.some((t) => matchesJsonType(value, t))) {
      errors.push(`${pointer}: expected type in [${allowed.join(", ")}]`);
      return;
    }
  }

  if (Object.hasOwn(schema, "const")) {
    if (!deepEqualJson(value, own(schema, "const"))) {
      errors.push(`${pointer}: value does not match const`);
    }
  }

  const enumVals = own(schema, "enum");
  if (Array.isArray(enumVals)) {
    if (!enumVals.some((candidate) => deepEqualJson(value, candidate))) {
      errors.push(`${pointer}: value is not one of the allowed enum values`);
    }
  }

  if (typeof value === "string") {
    const minLength = own(schema, "minLength");
    const maxLength = own(schema, "maxLength");
    const pattern = own(schema, "pattern");
    if (typeof minLength === "number" && value.length < minLength) {
      errors.push(`${pointer}: string length ${value.length} < minLength ${minLength}`);
    }
    if (typeof maxLength === "number" && value.length > maxLength) {
      errors.push(`${pointer}: string length ${value.length} > maxLength ${maxLength}`);
    }
    if (typeof pattern === "string") {
      try {
        if (!new RegExp(pattern, "u").test(value)) {
          errors.push(`${pointer}: string does not match pattern ${JSON.stringify(pattern)}`);
        }
      } catch {
        errors.push(`${pointer}: invalid schema pattern ${JSON.stringify(pattern)}`);
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    const min = own(schema, "minimum");
    const max = own(schema, "maximum");
    const exMin = own(schema, "exclusiveMinimum");
    const exMax = own(schema, "exclusiveMaximum");
    const multipleOf = own(schema, "multipleOf");
    if (typeof min === "number" && value < min)
      errors.push(`${pointer}: ${value} < minimum ${min}`);
    if (typeof max === "number" && value > max)
      errors.push(`${pointer}: ${value} > maximum ${max}`);
    if (typeof exMin === "number" && value <= exMin)
      errors.push(`${pointer}: ${value} <= exclusiveMinimum ${exMin}`);
    if (typeof exMax === "number" && value >= exMax)
      errors.push(`${pointer}: ${value} >= exclusiveMaximum ${exMax}`);
    if (typeof multipleOf === "number" && multipleOf > 0) {
      const rem = Math.abs(value / multipleOf - Math.round(value / multipleOf));
      if (rem > 1e-9) errors.push(`${pointer}: ${value} is not a multiple of ${multipleOf}`);
    }
  }

  if (Array.isArray(value)) {
    const minItems = own(schema, "minItems");
    const maxItems = own(schema, "maxItems");
    if (typeof minItems === "number" && value.length < minItems) {
      errors.push(`${pointer}: array length ${value.length} < minItems ${minItems}`);
    }
    if (typeof maxItems === "number" && value.length > maxItems) {
      errors.push(`${pointer}: array length ${value.length} > maxItems ${maxItems}`);
    }
    const items = own(schema, "items");
    if (
      typeof items === "boolean" ||
      (items !== null && typeof items === "object" && !Array.isArray(items))
    ) {
      for (let i = 0; i < value.length; i += 1) {
        validateNode(
          value[i],
          items as OutputJsonSchema,
          root,
          `${pointer}[${i}]`,
          errors,
          depth + 1,
        );
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value as Record<string, unknown>);
    const minProps = own(schema, "minProperties");
    const maxProps = own(schema, "maxProperties");
    if (typeof minProps === "number" && keys.length < minProps) {
      errors.push(`${pointer}: object has ${keys.length} keys < minProperties ${minProps}`);
    }
    if (typeof maxProps === "number" && keys.length > maxProps) {
      errors.push(`${pointer}: object has ${keys.length} keys > maxProperties ${maxProps}`);
    }
    const required = own(schema, "required");
    if (Array.isArray(required)) {
      for (const reqKey of required) {
        if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
          errors.push(`${pointer}: missing required property ${JSON.stringify(reqKey)}`);
        }
      }
    }
    const properties = own(schema, "properties");
    const propMap =
      properties !== null && typeof properties === "object" && !Array.isArray(properties)
        ? (properties as Record<string, unknown>)
        : undefined;
    const additional = own(schema, "additionalProperties");
    for (const k of keys) {
      const propSchema =
        propMap !== undefined && Object.hasOwn(propMap, k) ? propMap[k] : undefined;
      if (
        typeof propSchema === "boolean" ||
        (propSchema !== null && typeof propSchema === "object" && !Array.isArray(propSchema))
      ) {
        validateNode(
          own(value, k),
          propSchema as OutputJsonSchema,
          root,
          `${pointer}.${k}`,
          errors,
          depth + 1,
        );
      } else if (additional === false) {
        errors.push(`${pointer}: unexpected additional property ${JSON.stringify(k)}`);
      } else if (
        additional !== undefined &&
        typeof additional === "object" &&
        additional !== null &&
        !Array.isArray(additional)
      ) {
        validateNode(
          own(value, k),
          additional as OutputJsonSchema,
          root,
          `${pointer}.${k}`,
          errors,
          depth + 1,
        );
      }
    }
  }

  const allOf = own(schema, "allOf");
  if (Array.isArray(allOf)) {
    for (const sub of allOf) {
      if (
        typeof sub === "boolean" ||
        (sub !== null && typeof sub === "object" && !Array.isArray(sub))
      ) {
        validateNode(value, sub as OutputJsonSchema, root, pointer, errors, depth + 1);
      }
    }
  }
  const anyOf = own(schema, "anyOf");
  if (Array.isArray(anyOf)) {
    const matched = anyOf.some((sub) => {
      if (
        typeof sub !== "boolean" &&
        (sub === null || typeof sub !== "object" || Array.isArray(sub))
      )
        return false;
      const subErrors: string[] = [];
      validateNode(value, sub as OutputJsonSchema, root, pointer, subErrors, depth + 1);
      return subErrors.length === 0;
    });
    if (!matched) errors.push(`${pointer}: value did not match anyOf schema`);
  }
  const oneOf = own(schema, "oneOf");
  if (Array.isArray(oneOf)) {
    let matches = 0;
    for (const sub of oneOf) {
      if (
        typeof sub !== "boolean" &&
        (sub === null || typeof sub !== "object" || Array.isArray(sub))
      )
        continue;
      const subErrors: string[] = [];
      validateNode(value, sub as OutputJsonSchema, root, pointer, subErrors, depth + 1);
      if (subErrors.length === 0) matches += 1;
    }
    if (matches !== 1)
      errors.push(`${pointer}: value matched ${matches} schemas in oneOf (expected 1)`);
  }
  const notSchema = own(schema, "not");
  if (
    typeof notSchema === "boolean" ||
    (notSchema !== null && typeof notSchema === "object" && !Array.isArray(notSchema))
  ) {
    const subErrors: string[] = [];
    validateNode(value, notSchema as OutputJsonSchema, root, pointer, subErrors, depth + 1);
    if (subErrors.length === 0) errors.push(`${pointer}: value matched forbidden not schema`);
  }
}

/** Every way `value` breaks `schema` as 1.9 reads it; empty when it conforms. */
export function schemaErrorsOf1x(value: unknown, schema: OutputJsonSchema): readonly string[] {
  const errors: string[] = [];
  validateNode(value, schema, schema, "$", errors, 0);
  return errors;
}
