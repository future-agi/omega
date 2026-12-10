import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectModelRequestForProviderToolResultMedia } from "./model-provider-media.js";
import { ownField } from "./own-fields.js";
import * as masking from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Synthetic fixtures only; assertions expose booleans, never source values or spy arguments.
const held = ["fixture", 'spelling"', "slash\\", "+held"].join("-");
const incoming = ["fixture", "spelling", "+incoming"].join("-");
const literal = ["fixture", "literal%2B", "spelling"].join("-");
const marker = "[redacted]";
const encode = encodeURIComponent;
let savedEnvironment: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnvironment = process.env;
  process.env = Object.create(null) as NodeJS.ProcessEnv;
  masking.resetKnownSecretValuesSourcesForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  masking.resetKnownSecretValuesSourcesForTests();
  process.env = savedEnvironment;
});

function request(text: string): ModelRequest {
  return {
    agent: { id: "fixture-agent", name: "fixture-agent", instructions: "", model: "fixture-model" },
    messages: [
      { role: "system", content: text },
      { role: "developer", content: text },
      { role: "tool", toolCallId: "fixture-call", content: text },
      { role: "user", content: text },
      { role: "assistant", content: text }
    ],
    tools: [], modalities: ["text"]
  };
}
function protectedEquals(input: ModelRequest, expected: string): boolean {
  return input.messages.slice(0, 3).every((message) => ownField(message, "content") === expected);
}
function countExpansions(): (value: string) => number {
  const spy = vi.spyOn(globalThis, "encodeURIComponent");
  return (value) => spy.mock.calls.filter(([argument]) => argument === value).length;
}
function escaped(value: string, levels: number): string {
  for (let level = 0; level < levels; level += 1) value = JSON.stringify(value).slice(1, -1);
  return value;
}
function percentCase(value: string, mixed = false): string {
  return value.split("%").map((part, index) => index === 0 ? part
    : (mixed && index % 2 === 0 ? part.slice(0, 2) : part.slice(0, 2).toLowerCase()) + part.slice(2)).join("%");
}

describe("PS", () => {
  it("PS01", () => {
    process.env.FIXTURE_API_KEY = held;
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => { reads += 1; return [held, literal, literal]; });
    const encoded = encode(held);
    const variants = [held, escaped(held, 1), escaped(held, 2), escaped(held, 3), encoded, percentCase(encoded), percentCase(encoded, true)];
    const unrelated = literal.replace("%2B", "%2b");
    const text = [...variants, literal, encode(literal), unrelated].join(" | ");
    const expected = [...variants.map(() => marker), marker, marker, unrelated].join(" | ");
    const original = request(text);
    const before = JSON.stringify(original);
    const count = countExpansions();
    const bound = masking.maskModelRequestForProvider(original);
    expect(count(held) === 1 && count(literal) === 1 && reads === 1).toBe(true);
    expect(protectedEquals(bound, expected)).toBe(true);
    expect(bound !== original && bound.messages[0] !== original.messages[0]
      && bound.messages[3] === original.messages[3] && bound.messages[4] === original.messages[4]
      && JSON.stringify(original) === before).toBe(true);
    for (let index = 0; index < 3; index += 1) {
      const remasked = masking.maskModelRequestForProvider(bound);
      expect(protectedEquals(remasked, expected)
        && masking.composeProviderText(remasked.messages[2]!, [text]) === expected).toBe(true);
    }
    expect(count(held) === 1 && count(literal) === 1 && reads === 1).toBe(true);
  });

  it("PS02", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => { reads += 1; return reads <= 2 ? [held] : []; });
    const original = request(held);
    const count = countExpansions();
    const first = masking.maskModelRequestForProvider(original);
    const second = masking.maskModelRequestForProvider(original);
    expect(count(held) === 2 && reads === 2 && first !== second
      && protectedEquals(first, marker) && protectedEquals(second, marker)).toBe(true);
    const third = masking.maskModelRequestForProvider(original);
    expect(count(held) === 2 && reads === 3 && protectedEquals(third, held)).toBe(true);
    expect(masking.composeProviderText(first, [held]) === marker
      && masking.composeProviderText(second, [held]) === marker
      && masking.composeProviderText(third, [held]) === held
      && masking.composeProviderText(original, [held]) === held
      && protectedEquals(original, held)).toBe(true);
    expect(count(held) === 2 && reads === 3).toBe(true);
  });

  it("PS03", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => { reads += 1; return [held, held]; });
    const count = countExpansions();
    const original = request(`before ${held} after`);
    const first = masking.maskModelRequestSecrets(original);
    expect(protectedEquals(first, `before ${marker} after`) && count(held) === 1 && reads === 1).toBe(true);
    const second = masking.maskModelRequestSecrets(original);
    expect(JSON.stringify(first) === JSON.stringify(second) && count(held) === 2 && reads === 2).toBe(true);
  });

  it("PS04", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => { reads += 1; return [held, held]; });
    const text = `before ${percentCase(encode(held))} after`;
    const count = countExpansions();
    expect(masking.maskKnownCredentialValues(text) === `before ${marker} after`
      && count(held) === 1 && reads === 1).toBe(true);
    expect(masking.maskKnownCredentialValues(text) === `before ${marker} after`
      && count(held) === 2 && reads === 2).toBe(true);
  });

  it("PS05", () => {
    const prefix = ["fixture", "projection", "prefix"].join("-");
    const placeholder = "[image:image/png omitted: unsupported transport]";
    const joined = `${prefix}\n${placeholder}`;
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => { reads += 1; return reads === 1 ? [joined] : []; });
    const original = request("ordinary text");
    original.messages[2] = { role: "tool", toolCallId: "fixture-call", content: [
      { type: "text", text: prefix }, { type: "image", mimeType: "image/png", data: "AA==" }
    ] };
    const before = JSON.stringify(original);
    const provider: ModelProvider = {
      id: "fixture-provider", supports: ["text"],
      async generate() { throw new Error("Fixture provider must not be called."); }
    };
    const count = countExpansions();
    const bound = masking.maskModelRequestForProvider(original);
    const projected = projectModelRequestForProviderToolResultMedia(provider, bound);
    const delegated = masking.maskModelRequestForProvider(projected);
    expect(projected !== bound && ownField(delegated.messages[2]!, "content") === marker
      && ownField(delegated.messages[2]!, "toolCallId") === "fixture-call").toBe(true);
    expect(masking.composeProviderText(delegated, [joined]) === marker
      && count(joined) === 1 && reads === 1 && JSON.stringify(original) === before).toBe(true);
  });

  it("PS06", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => { reads += 1; return reads === 1 ? [held] : reads < 4 ? [incoming] : []; });
    const text = `${held} | ${incoming}`;
    const original = request(text);
    const count = countExpansions();
    const bound = masking.maskModelRequestForProvider(original);
    const sibling = masking.carryProviderRequestMask(bound, { ...original });
    expect(protectedEquals(sibling, `${marker} | ${incoming}`)
      && count(held) === 1 && count(incoming) === 0 && reads === 1).toBe(true);
    const refreshed = masking.refreshProviderRequestMask(bound);
    expect(protectedEquals(refreshed, `${marker} | ${marker}`)
      && count(held) === 2 && count(incoming) === 1 && reads === 2).toBe(true);
    expect(protectedEquals(masking.maskModelRequestForProvider(sibling), `${marker} | ${marker}`)
      && masking.composeProviderText(sibling, [text]) === `${marker} | ${marker}`).toBe(true);
    masking.refreshProviderRequestMask(sibling);
    masking.refreshProviderRequestMask(bound);
    expect(count(held) === 2 && count(incoming) === 1 && reads === 4
      && masking.composeProviderText(bound, [text]) === `${marker} | ${marker}`
      && protectedEquals(original, text)).toBe(true);
  });

  it("PS07", () => {
    let firstReads = 0;
    let addedReads = 0;
    masking.registerKnownSecretValuesSource(() => { firstReads += 1; return [held]; });
    const count = countExpansions();
    const bound = masking.maskModelRequestForProvider(request(`${held} | ${incoming}`));
    masking.registerKnownSecretValuesSource(() => { addedReads += 1; return [incoming]; });
    const unchanged = masking.maskModelRequestForProvider(bound);
    expect(protectedEquals(unchanged, `${marker} | ${incoming}`)
      && firstReads === 1 && addedReads === 0 && count(held) === 1 && count(incoming) === 0).toBe(true);
    const refreshed = masking.refreshProviderRequestMask(bound);
    expect(protectedEquals(refreshed, `${marker} | ${marker}`)
      && firstReads === 2 && addedReads === 1 && count(held) === 2 && count(incoming) === 1).toBe(true);
  });

  it("PS08", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => { reads += 1; return { values: [held], complete: reads !== 1 }; });
    const original = request(`ordinary ${held} | ${incoming}`);
    const count = countExpansions();
    const bound = masking.maskModelRequestForProvider(original);
    expect(protectedEquals(bound, marker) && count(held) === 1 && reads === 1).toBe(true);
    expect(protectedEquals(masking.maskModelRequestForProvider(bound), marker)
      && count(held) === 1 && reads === 1).toBe(true);
    const refreshed = masking.refreshProviderRequestMask(bound);
    expect(protectedEquals(refreshed, marker) && count(held) === 1 && reads === 2
      && masking.composeProviderText(refreshed, [incoming]) === marker
      && refreshed.messages[3] === original.messages[3] && refreshed.messages[4] === original.messages[4]).toBe(true);
  });

  it("PS09", () => {
    let reads = 0;
    masking.registerKnownSecretValuesSource(() => {
      reads += 1;
      return { values: reads < 3 ? [held] : [incoming], complete: reads !== 2 };
    });
    const original = request(`ordinary ${held} | ${incoming}`);
    const count = countExpansions();
    const bound = masking.maskModelRequestForProvider(original);
    const sibling = masking.carryProviderRequestMask(bound, { ...original });
    expect(protectedEquals(bound, `ordinary ${marker} | ${incoming}`) && count(held) === 1 && reads === 1).toBe(true);
    const incomplete = masking.refreshProviderRequestMask(bound);
    expect(protectedEquals(incomplete, marker) && count(held) === 1 && count(incoming) === 0 && reads === 2).toBe(true);
    const later = masking.refreshProviderRequestMask(sibling);
    expect(protectedEquals(later, marker) && count(held) === 2 && count(incoming) === 1 && reads === 3).toBe(true);
    expect(protectedEquals(masking.maskModelRequestForProvider(bound), marker)
      && masking.composeProviderText(sibling, ["ordinary text"]) === marker
      && later.messages[3] === original.messages[3] && later.messages[4] === original.messages[4]).toBe(true);
    masking.refreshProviderRequestMask(later);
    expect(count(held) === 2 && count(incoming) === 1 && reads === 4).toBe(true);
  });
});
