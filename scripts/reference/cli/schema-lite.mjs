/**
 * A small JSON Schema (2020-12 subset) validator, enough for schemas/reference-model.schema.json:
 * $ref into #/$defs, type, enum, const, required, properties, additionalProperties:false, items,
 * pattern, minimum. Used by the tests and by `--check` so Lane B needs no extra dependency; the
 * authoritative validator is Lane A's scripts/reference/model.
 */
export function validate(schema, value, root = schema, at = "$", errors = []) {
  if (schema.$ref) {
    const target = schema.$ref.replace(/^#\//, "").split("/").reduce((node, key) => node?.[key], root);
    if (!target) {
      errors.push(`${at}: unresolved ${schema.$ref}`);
      return errors;
    }
    return validate(target, value, root, at, errors);
  }
  if ("const" in schema && value !== schema.const) errors.push(`${at}: expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  if (schema.type) {
    const actual = Array.isArray(value) ? "array" : value === null ? "null" : Number.isInteger(value) ? "integer" : typeof value;
    const ok = schema.type === actual || (schema.type === "number" && actual === "integer");
    if (!ok) {
      errors.push(`${at}: expected ${schema.type}, got ${actual}`);
      return errors;
    }
  }
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: ${value} < ${schema.minimum}`);
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => validate(schema.items, item, root, `${at}[${i}]`, errors));
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required ?? []) if (!(key in value)) errors.push(`${at}: missing ${key}`);
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties?.[key]) validate(schema.properties[key], item, root, `${at}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property ${key}`);
    }
  }
  return errors;
}
