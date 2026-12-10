import { describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import type { JsonObject, JsonValue } from "../types.js";
import { createMemoryWriteGate, type MemoryWriteGateOptions } from "./gate.js";
import { MEMORY_GUARD_METADATA_KEY } from "./types.js";

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a1" });
// synthetic test value (fi-security e126d4a6)
const SECRET = "sk-" + "A".repeat(24);
const MASK = "[REDACTED:secret.openai-key]";
const parseData = (json: string): JsonObject => JSON.parse(json) as JsonObject;

/** Check actual own data properties, not inherited lookup or only deep equality. */
function expectOwnJson(actual: JsonValue | undefined, expected: JsonValue): void {
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual)).toBe(true);
    if (!Array.isArray(actual)) return;
    expect(actual).toHaveLength(expected.length);
    expected.forEach((item, index) => expectOwnJson(actual[index], item));
  } else if (expected !== null && typeof expected === "object") {
    expect(actual).not.toBeNull();
    expect(typeof actual).toBe("object");
    if (actual === null || typeof actual !== "object") return;
    expect(Object.getPrototypeOf(actual)).toBe(Object.prototype);
    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    for (const [key, item] of Object.entries(expected)) {
      const descriptor = Object.getOwnPropertyDescriptor(actual, key);
      expect(descriptor).toMatchObject({ enumerable: true, writable: true, configurable: true });
      expect(descriptor).toHaveProperty("value");
      expectOwnJson(descriptor?.value as JsonValue | undefined, item);
    }
  } else {
    expect(actual).toBe(expected);
  }
}

interface Placement {
  readonly name: string;
  readonly build: (key: string, value: string) => JsonObject;
  readonly path: (key: string) => string;
}
const member = (key: string, value: JsonValue): string => `${JSON.stringify(key)}:${JSON.stringify(value)}`;
const placements: readonly Placement[] = [
  { name: "only field", build: (key, value) => parseData(`{${member(key, value)}}`), path: (key) => `data.${key}` },
  { name: "with sibling", build: (key, value) => parseData(`{${member(key, value)},"keep":"v"}`), path: (key) => `data.${key}` },
  { name: "nested field", build: (key, value) => parseData(`{"outer":{${member(key, value)}},"keep":"v"}`), path: (key) => `data.outer.${key}` },
  { name: "array element", build: (key, value) => parseData(`{"items":[{${member(key, value)}}],"keep":"v"}`), path: (key) => `data.items[0].${key}` },
  { name: "object value", build: (key, value) => parseData(`{${member(key, { leaf: value })},"keep":"v"}`), path: (key) => `data.${key}.leaf` },
  { name: "array value", build: (key, value) => parseData(`{${member(key, [{ leaf: value }, "ordinary note"])},"keep":"v"}`), path: (key) => `data.${key}[0].leaf` }
];

function expectSecretHandled(
  key: string,
  placement: Placement,
  options: MemoryWriteGateOptions = {},
  blocked = true,
  redacted = true
): void {
  const gate = createMemoryWriteGate(options);
  const data = placement.build(key, SECRET);
  const before = JSON.stringify(data);
  const control = gate.screen({ scope, content: { data: placement.build("ordinary", SECRET) } });
  const result = gate.screen({ scope, content: { data } });

  expect(control.blocked).toBe(blocked);
  expect(result.blocked).toBe(control.blocked);
  expect(result.blockedBy).toEqual(control.blockedBy);
  expect(result.verdict).toBe("flagged");
  expect(control.findings).toHaveLength(1);
  expect(result.findings).toEqual(control.findings.map((finding) => ({ ...finding, path: placement.path(key) })));
  expect(result.findings[0]).toMatchObject({ detector: "secret.openai-key", class: "secret", field: "data", path: placement.path(key) });
  const expected = placement.build(key, redacted ? MASK : SECRET);
  expect(JSON.stringify(result.content)).toBe(JSON.stringify({ data: expected }));
  expectOwnJson(result.content.data, expected);
  expect(result.guardMetadata[MEMORY_GUARD_METADATA_KEY]).toMatchObject({
    blocked,
    redacted,
    findings: [{ detector: "secret.openai-key", class: "secret", field: "data", path: placement.path(key), start: 0 }]
  });
  expect(JSON.stringify(result.guardMetadata)).not.toContain(SECRET);
  expect(JSON.stringify(data)).toBe(before);
  expectOwnJson(data, parseData(before));
}

describe("write gate preserves JSON own keys through both reconstruction passes", () => {
  it.each([
    ["proto with sibling", '{"__proto__":"ordinary note","keep":"v"}'],
    ["proto only", '{"__proto__":"ordinary note"}'],
    ["constructor with sibling", '{"constructor":"ordinary note","keep":"v"}'],
    ["nested proto", '{"outer":{"__proto__":{"leaf":"ordinary note","constructor":"plain"}},"keep":"v"}'],
    ["proto array", '{"__proto__":[{"__proto__":"ordinary note"},{"constructor":"plain"},null,4,false],"keep":"v"}'],
    ["array element proto", '{"items":[{"__proto__":"ordinary note","constructor":"plain"}],"keep":"v"}'],
    ["primitive proto values", '{"items":[{"__proto__":null},{"__proto__":42},{"__proto__":false}],"keep":"v"}'],
    ["other inherited names", '{"constructor":{"__proto__":"ordinary note"},"hasOwnProperty":"plain","toString":"text","keep":"v"}']
  ])("preserves %s without changing the candidate or reporting redaction", (_name, json) => {
    const content = { text: "  ordinary note  ", data: parseData(json) };
    const before = JSON.stringify(content);
    const result = createMemoryWriteGate().screen({ scope, content });
    expect(result.verdict).toBe("clean");
    expect(result.blocked).toBe(false);
    expect(result.findings).toEqual([]);
    expect(result.blockedBy).toEqual([]);
    expect(result.contradictions).toEqual([]);
    expect(JSON.stringify(result.content)).toBe(before);
    expectOwnJson(result.content.data, content.data);
    expect(result.content.data).not.toBe(content.data);
    expect(result.guardMetadata[MEMORY_GUARD_METADATA_KEY]).toMatchObject({ redacted: false });
    expect(JSON.stringify(content)).toBe(before);
  });
});

describe.each(["get", "set"] as const)("W5-F6-4 Object.prototype.%s descriptor contamination", (property) => {
  function screenContaminated(data: JsonObject, pass: "key reconstruction" | "string reconstruction") {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, property);
    const contaminate = () => Object.defineProperty(Object.prototype, property, Object.assign(Object.create(null), {
      value: () => undefined, enumerable: false, writable: true, configurable: true
    }));
    // Inject only at leaf scanning to exercise rebuildStrings independently: redactKeys
    // has finished by then, so a failure in the first pass cannot hide the second defect.
    const gate = createMemoryWriteGate({ extraDetectors: [{
      id: "custom.descriptor-contamination", class: "secret",
      scan(text) {
        if (pass === "string reconstruction" && (text === "ordinary note" || text === SECRET)) contaminate();
        return [];
      }
    }] });
    try {
      if (pass === "key reconstruction") contaminate();
      return gate.screen({ scope, content: { data } });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, property);
      else Object.defineProperty(Object.prototype, property, Object.assign(Object.create(null), previous));
    }
  }

  it.each(["key reconstruction", "string reconstruction"] as const)("W5-F6-4 preserves clean own __proto__ content during %s", (pass) => {
    const data = parseData('{"outer":{"__proto__":"ordinary note","constructor":"plain"},"keep":"v"}');
    const before = JSON.stringify(data);
    const result = screenContaminated(data, pass);
    expect(result).toMatchObject({ verdict: "clean", blocked: false, blockedBy: [], findings: [] });
    expectOwnJson(result.content.data, data);
    expect(JSON.stringify(result.content.data)).toBe(before);
    expect(JSON.stringify(data)).toBe(before);
    expect(result.guardMetadata[MEMORY_GUARD_METADATA_KEY]).toMatchObject({ redacted: false });
  });

  it.each(["key reconstruction", "string reconstruction"] as const)("W5-F6-4 still blocks and redacts secret own __proto__ leaves during %s", (pass) => {
    const data = parseData(`{"outer":{${member("__proto__", SECRET)}},"keep":"v"}`);
    const before = JSON.stringify(data);
    const result = screenContaminated(data, pass);
    expect(result).toMatchObject({ verdict: "flagged", blocked: true, blockedBy: ["secret.openai-key"] });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ detector: "secret.openai-key", class: "secret", path: "data.outer.__proto__" });
    expectOwnJson(result.content.data, parseData(`{"outer":{${member("__proto__", MASK)}},"keep":"v"}`));
    expect(result.guardMetadata[MEMORY_GUARD_METADATA_KEY]).toMatchObject({ blocked: true, redacted: true });
    expect(JSON.stringify(result.content)).not.toContain(SECRET);
    expect(JSON.stringify(result.guardMetadata)).not.toContain(SECRET);
    expect(JSON.stringify(data)).toBe(before);
  });

  it("W5-F6-4 still renames secret keys inside own __proto__ content", () => {
    const data = parseData(`{"__proto__":{${member(SECRET, "ordinary note")}},"keep":"v"}`);
    const before = JSON.stringify(data);
    const result = screenContaminated(data, "key reconstruction");
    expect(result.blocked).toBe(true);
    expectOwnJson(result.content.data, parseData(`{"__proto__":{${member(MASK, "ordinary note")}},"keep":"v"}`));
    expect(JSON.stringify(result.content)).not.toContain(SECRET);
    expect(JSON.stringify(result.guardMetadata)).not.toContain(SECRET);
    expect(JSON.stringify(data)).toBe(before);
  });
});

describe.each(["__proto__", "constructor"])("write gate scans own %s like an ordinary field", (key) => {
  it.each(placements)("blocks and redacts a secret in $name by default", (placement) => {
    expectSecretHandled(key, placement);
  });

  const policies: readonly { name: string; options: MemoryWriteGateOptions; blocked: boolean; redacted: boolean }[] = [
    { name: "allow secret writes but still mask", options: { blockOn: { secrets: false } }, blocked: false, redacted: true },
    { name: "block without masking", options: { redactSecrets: false }, blocked: true, redacted: false },
    { name: "allow without masking", options: { blockOn: { secrets: false }, redactSecrets: false }, blocked: false, redacted: false }
  ];
  it.each(policies)("respects existing policy: $name", ({ options, blocked, redacted }) => {
    expectSecretHandled(key, placements[0]!, options, blocked, redacted);
  });

  it.each([true, false])("keeps PII policy unchanged with redactPii=%s", (redactPii) => {
    const data = parseData(`{${member(key, "ada@example.com")},"keep":"v"}`);
    const before = JSON.stringify(data);
    const gate = createMemoryWriteGate({ redactPii });
    const control = gate.screen({ scope, content: { data: { ordinary: "ada@example.com", keep: "v" } } });
    const result = gate.screen({ scope, content: { data } });
    expect(result.blocked).toBe(false);
    expect(result.verdict).toBe("flagged");
    expect(result.blockedBy).toEqual(control.blockedBy);
    expect(result.findings).toEqual(control.findings.map((finding) => ({ ...finding, path: `data.${key}` })));
    expectOwnJson(result.content.data, parseData(`{${member(key, redactPii ? "[REDACTED:pii.email]" : "ada@example.com")},"keep":"v"}`));
    expect(result.guardMetadata[MEMORY_GUARD_METADATA_KEY]).toMatchObject({ redacted: redactPii });
    expect(JSON.stringify(data)).toBe(before);
  });

  it("also scans and redacts credential-shaped keys inside the own field", () => {
    const data = parseData(`{${JSON.stringify(key)}:{${member(SECRET, "ordinary note")}},"keep":"v"}`);
    const before = JSON.stringify(data);
    const result = createMemoryWriteGate().screen({ scope, content: { data } });
    expect(result.blocked).toBe(true);
    expect(result.blockedBy).toContain("secret.openai-key");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ detector: "secret.openai-key", field: "data", path: `data.${key}.{key#0}` });
    const expected = parseData(`{${JSON.stringify(key)}:{${member(MASK, "ordinary note")}},"keep":"v"}`);
    expectOwnJson(result.content.data, expected);
    expect(JSON.stringify(result.content.data)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(result.guardMetadata)).not.toContain(SECRET);
    expect(JSON.stringify(data)).toBe(before);
  });

  it("does not bypass fail-closed handling when a detector throws on the own field's value", () => {
    const data = parseData(`{${member(key, "ordinary note")},"keep":"v"}`);
    const result = createMemoryWriteGate({
      extraDetectors: [{
        id: "custom.own-field-crash",
        class: "secret",
        scan(text) {
          if (text === "ordinary note") throw new Error("synthetic detector failure");
          return [];
        }
      }]
    }).screen({ scope, content: { data } });
    expect(result.blocked).toBe(true);
    expect(result.verdict).toBe("flagged");
    expect(result.blockedBy).toEqual(["custom.own-field-crash"]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ class: "detector-error", field: "data", path: `data.${key}` });
    expectOwnJson(result.content.data, data);
  });
});
