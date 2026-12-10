import { describe, expect, it } from "vitest";
import { formatSchemaErrors, validateAgainstSchema } from "./tool-contract.js";
import type { JsonObject } from "./types.js";

// pattern, format, anyOf, oneOf and allOf are enforced. An invalid pattern and an unknown format are
// ignored, never a failure, so a model-written schema with an odd keyword does not reject everything.

const errors = (value: unknown, schema: JsonObject) => validateAgainstSchema(value, schema).errors.map((e) => `${e.path || "/"} ${e.message}`);

describe("pattern", () => {
  it.each([
    ["INV-0042", true],
    ["inv-42", false]
  ])("%s against ^INV-\\d{4}$ passes: %s", (value, passes) => {
    expect(validateAgainstSchema(value, { type: "string", pattern: "^INV-\\d{4}$" }).valid).toBe(passes);
  });

  it("names the pattern in the error", () => {
    expect(errors("x", { pattern: "^a+$" })).toEqual(["/ must match the pattern ^a+$"]);
  });

  it("ignores a pattern that is not a valid regular expression", () => {
    expect(validateAgainstSchema("anything", { type: "string", pattern: "([" }).valid).toBe(true);
  });

  it("applies only to strings", () => {
    expect(validateAgainstSchema(42, { pattern: "^a$" }).valid).toBe(true);
  });
});

describe("format", () => {
  const cases: Array<[string, string, boolean]> = [
    ["date-time", "2026-10-02T12:30:00Z", true],
    ["date-time", "2026-10-02T12:30:00.123+05:30", true],
    ["date-time", "2026-10-02 12:30", false],
    ["date-time", "2026-13-02T12:30:00Z", false],
    ["date", "2026-10-02", true],
    ["date", "2026-02-30", false],
    ["time", "12:30:00Z", true],
    ["time", "25:00:00Z", false],
    ["email", "ops@example.com", true],
    ["email", "not an email", false],
    ["uri", "https://example.com/a?b=c", true],
    ["uri", "example.com", false],
    ["uuid", "123e4567-e89b-12d3-a456-426614174000", true],
    ["uuid", "123e4567", false],
    ["ipv4", "192.168.0.1", true],
    ["ipv4", "256.1.1.1", false],
    ["ipv6", "2001:db8::1", true],
    ["ipv6", "2001:db8::g", false],
    ["hostname", "api.example.com", true],
    ["hostname", "-bad-.com", false]
  ];
  it.each(cases)("%s: %s → %s", (format, value, passes) => {
    expect(validateAgainstSchema(value, { type: "string", format }).valid).toBe(passes);
  });

  it("says which format failed", () => {
    expect(errors("nope", { format: "email" })).toEqual(["/ must be a valid email"]);
  });

  it("ignores a format it does not know", () => {
    expect(validateAgainstSchema("anything", { type: "string", format: "x-custom-id" }).valid).toBe(true);
  });
});

describe("anyOf, oneOf and allOf", () => {
  const idOrEmail: JsonObject = { anyOf: [{ type: "integer" }, { type: "string", format: "email" }] };
  it("anyOf passes when one branch does", () => {
    expect(validateAgainstSchema(7, idOrEmail).valid).toBe(true);
    expect(validateAgainstSchema("a@b.co", idOrEmail).valid).toBe(true);
    expect(errors("nope", idOrEmail)).toEqual(["/ must match at least one of the anyOf schemas"]);
  });

  it("oneOf passes only when exactly one branch does", () => {
    const schema: JsonObject = { oneOf: [{ type: "number", minimum: 0 }, { type: "number", maximum: 10 }] };
    expect(validateAgainstSchema(-5, schema).valid).toBe(true);
    expect(validateAgainstSchema(50, schema).valid).toBe(true);
    expect(errors(5, schema)).toEqual(["/ must match exactly one of the oneOf schemas (matched 2)"]);
    expect(errors("x", schema)).toEqual(["/ must match exactly one of the oneOf schemas (matched 0)"]);
  });

  it("allOf reports every branch's errors at their paths", () => {
    const schema: JsonObject = {
      allOf: [
        { type: "object", required: ["id"] },
        { type: "object", properties: { id: { type: "string", pattern: "^u_" } } }
      ]
    };
    expect(validateAgainstSchema({ id: "u_1" }, schema).valid).toBe(true);
    expect(errors({}, schema)).toEqual(["/id is required"]);
    expect(errors({ id: "x" }, schema)).toEqual(["/id must match the pattern ^u_"]);
  });

  it("composes inside properties, with the model-readable message", () => {
    const schema: JsonObject = {
      type: "object",
      properties: { contact: { anyOf: [{ type: "string", format: "email" }, { type: "string", format: "uri" }] } }
    };
    expect(formatSchemaErrors(validateAgainstSchema({ contact: "call me" }, schema).errors)).toBe(
      "input.contact must match at least one of the anyOf schemas"
    );
  });
});

describe("exclusive bounds, if/then/else, patternProperties values and additionalProperties schemas", () => {
  it("exclusiveMinimum rejects the bound itself", () => {
    expect(errors(0, { type: "number", exclusiveMinimum: 0 })).toEqual(["/ must be > 0"]);
    expect(errors(0.5, { type: "number", exclusiveMinimum: 0 })).toEqual([]);
  });

  it("exclusiveMaximum rejects the bound itself", () => {
    expect(errors(5, { exclusiveMaximum: 5 })).toEqual(["/ must be < 5"]);
  });

  it("draft-4 boolean exclusive bounds", () => {
    expect(errors(1, { minimum: 1, exclusiveMinimum: true })).toEqual(["/ must be > 1"]);
    expect(errors(3, { maximum: 3, exclusiveMaximum: true })).toEqual(["/ must be < 3"]);
  });

  it("if/then/else applies the matching branch", () => {
    const schema: JsonObject = {
      type: "object",
      if: { properties: { kind: { const: "card" } }, required: ["kind"] },
      then: { required: ["last4"] },
      else: { required: ["iban"] }
    };
    expect(errors({ kind: "card" }, schema)).toEqual(["/last4 is required"]);
    expect(errors({ kind: "bank" }, schema)).toEqual(["/iban is required"]);
    expect(errors({ kind: "card", last4: "1234" }, schema)).toEqual([]);
  });

  it("an if that uses an unchecked keyword never applies then", () => {
    expect(errors("x", { if: { format: "x-custom" }, then: { maxLength: 0 } })).toEqual([]);
  });

  it("patternProperties checks the values of matching keys", () => {
    const schema: JsonObject = {
      type: "object",
      properties: { "x-id": { type: "string" } },
      patternProperties: { "^x-": { type: "string", minLength: 2 } }
    };
    expect(errors({ "x-a": 1 }, schema)).toEqual(["/x-a must be a string"]);
    expect(errors({ "x-id": "a" }, schema)).toEqual(["/x-id must be at least 2 character(s)"]);
  });

  it("a patternProperties key that does not compile is skipped", () => {
    expect(errors({ a: 1 }, { patternProperties: { "[": { type: "string" } } })).toEqual([]);
  });

  it("additionalProperties as a schema checks extra values", () => {
    expect(errors({ id: "1", n: "x" }, { properties: { id: { type: "string" } }, additionalProperties: { type: "number" } })).toEqual(["/n must be a number"]);
  });
});
