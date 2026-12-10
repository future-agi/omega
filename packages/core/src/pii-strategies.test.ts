import { createHash } from "node:crypto";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { PiiRedactionMiddlewareOptions } from "./prebuilt-middleware.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext, RuntimeMiddlewareToolResultContext } from "./runtime-middleware.js";
import type { AgentSpec, ContentPart, Message, ModelRequest, ModelResponse, ToolResult } from "./types.js";

type Kind = "email" | "phone" | "card" | "ip" | "iban";
type Boundary = "input" | "toolResult" | "output";
type Strategy = "redact" | "mask" | "hash" | "block";
interface Options {
  detectors?: readonly Kind[];
  applyTo?: readonly Boundary[];
  strategy?: Strategy;
  replacement?: (kind: Kind) => string;
  name?: string;
  structuredToolResults?: boolean;
}

const agent: AgentSpec = { id: "pii", name: "PII fixture", instructions: "Answer.", model: "fixture", tools: [] };
const context = {} as RuntimeMiddlewareContext; // These stateless hooks do not use runtime context.
const toolContext = {} as RuntimeMiddlewareToolResultContext;
const request = (content: Message["content"]): ModelRequest => ({
  agent, messages: [{ role: "user", content }], tools: [], modalities: ["text"]
});
const toolResult = (content: ToolResult["content"]): ToolResult => ({ id: "lookup-1", name: "lookup", ok: true, content });
async function factory(options: Options = {}): Promise<RuntimeMiddleware> {
  // Resolve at test time: the RED parent must fail assertions, never test collection/imports.
  const module = await import("./prebuilt-middleware.js");
  return (module.piiRedactionMiddleware as (options: Options) => RuntimeMiddleware)(options);
}
async function transform(middleware: RuntimeMiddleware, text: string, boundary: Boundary = "input"): Promise<string> {
  if (boundary === "input") {
    const original = request(text);
    return String(((await middleware.beforeModel?.(original, context)) ?? original).messages[0]!.content);
  }
  if (boundary === "toolResult") {
    const original = toolResult(text);
    return String(((await middleware.afterTool?.(original, toolContext)) ?? original).content);
  }
  const original = { content: text };
  return String(((await middleware.afterModel?.(original, context)) ?? original).content);
}
const fixtures: readonly { kind: Kind; value: string }[] = [
  { kind: "email", value: "person@example.com" },
  { kind: "phone", value: "+1 (415) 555-0100" },
  { kind: "card", value: "4111-1111-1111-1111" },
  { kind: "ip", value: "192.168.10.25" },
  { kind: "iban", value: "GB82WEST12345698765432" }
];
const mask = (text: string): string => "*".repeat(Math.max(0, text.length - 4)) + text.slice(-4);
const hash = (kind: Kind, text: string): string => `${kind}:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;

describe("PII strategies (deterministic middleware fixtures)", () => {
  for (const { kind, value } of fixtures) {
    for (const strategy of ["mask", "hash"] as const) {
      it(`${strategy} transforms the complete ${kind} match at every selected boundary`, async () => {
        const replacement = vi.fn(() => "must not be used");
        const middleware = await factory({ strategy, detectors: [kind], applyTo: ["input", "toolResult", "output"], replacement });
        const expected = strategy === "mask" ? mask(value) : hash(kind, value);
        for (const boundary of ["input", "toolResult", "output"] as const) {
          expect(await transform(middleware, `Value: ${value}; again: ${value}!`, boundary))
            .toBe(`Value: ${expected}; again: ${expected}!`);
        }
        expect(replacement).not.toHaveBeenCalled();
      });
    }
    it(`block rejects ${kind} at each boundary without disclosing values or caller text`, async () => {
      const replacement = vi.fn(() => value);
      const middleware = await factory({ strategy: "block", detectors: [kind], applyTo: ["input", "toolResult", "output"], name: value, replacement });
      for (const boundary of ["input", "toolResult", "output"] as const) {
        const outcome = await transform(middleware, `private-context ${value}`, boundary).then(() => undefined, (error: unknown) => error);
        expect(outcome).toBeInstanceOf(Error);
        const error = outcome as Error;
        expect(error.message).toBe(`PII ${kind} blocked at ${boundary}`);
        expect(String(error)).not.toContain(value);
        expect(error.stack).not.toContain(value);
        expect(error.message).not.toContain("private-context");
        expect(error.cause).toBeUndefined();
        expect(JSON.stringify(error)).not.toContain(value);
      }
      expect(replacement).not.toHaveBeenCalled();
    });
  }

  it("preserves byte-identical legacy defaults and applies the same redact default to opt-in output", async () => {
    const input = "Email person@example.com; phone +1 (415) 555-0100; card (4111-1111-1111-1111). 2 items; invalid 4111111111111112; IP 1.2.3.4; IBAN GB82WEST12345698765432";
    const expected = "Email [REDACTED_EMAIL]; phone [REDACTED_PHONE]; card ([REDACTED_CARD]). 2 items; invalid 4111111111111112; IP 1.2.3.4; IBAN GB82WEST12345698765432";
    for (const options of [{}, { strategy: "redact" as const }]) {
      const middleware = await factory(options);
      expect(await transform(middleware, input)).toBe(expected);
      expect(await transform(middleware, input, "toolResult")).toBe(expected);
      expect(await transform(middleware, input, "output")).toBe(input);
    }
    expect(await transform(await factory({ applyTo: ["output"] }), input, "output")).toBe(expected);
  });

  it("validates whole IPv4 candidates without redacting invalid octets or fragments", async () => {
    const middleware = await factory({ detectors: ["ip"] });
    const valid = "0.0.0.0; 255.255.255.255; (192.168.1.1). 10.0.0.1 10.0.0.2";
    expect(await transform(middleware, valid)).toBe("[REDACTED_IP]; [REDACTED_IP]; ([REDACTED_IP]). [REDACTED_IP] [REDACTED_IP]");
    const invalid = "256.1.2.3; 1.999.2.3; 1234.1.2.3; 1.2.3; 1.2.3.4.5; x1.2.3.4; 1.2.3.4x";
    expect(await transform(middleware, invalid)).toBe(invalid);
    // Opting into IPv4 must not reinterpret invalid quads as phone numbers.
    const all = await factory({ detectors: ["ip", "phone"] });
    expect(await transform(all, "999.999.999.999; 255.255.255.255"))
      .toBe("999.999.999.999; [REDACTED_IP]");
  });

  for (const strategy of ["redact", "mask", "hash", "block"] as const) {
    it(`${strategy} handles IPv4 after numeric prefixes without consuming the prefix`, async () => {
      const value = "192.168.10.25";
      const middleware = await factory({ detectors: ["ip"], strategy, applyTo: ["input", "toolResult", "output"] });
      const expected = strategy === "mask" ? mask(value) : strategy === "hash" ? hash("ip", value) : "[REDACTED_IP]";
      for (const prefix of ["1) ", "12 ", "123-", "1) ("]) {
        const suffix = prefix.endsWith("(") ? ")" : "";
        for (const boundary of ["input", "toolResult", "output"] as const) {
          const result = transform(middleware, prefix + value + suffix, boundary);
          if (strategy === "block") await expect(result).rejects.toThrow(`PII ip blocked at ${boundary}`);
          else expect(await result).toBe(prefix + expected + suffix);
        }
      }
    });
  }

  it("does not reinterpret fragments of invalid dotted tokens through the numeric fallback", async () => {
    const invalid = "v1.2.3.4.5; x192.168.10.25; 192.168.10.25x; 1.192.168.10.25; 1) 999.999.999.999";
    for (const detectors of [["ip"], ["ip", "phone", "card"]] satisfies Kind[][]) {
      expect(await transform(await factory({ detectors }), invalid)).toBe(invalid);
    }
  });

  it("keeps prefixed IP replacements literal and does not change legacy numeric matching without IP", async () => {
    const input = "1) 192.168.10.25";
    const replacement = vi.fn(() => "$&:192.168.10.25:person@example.com");
    expect(await transform(await factory({ detectors: ["ip", "email"], replacement }), input))
      .toBe("1) $&:192.168.10.25:person@example.com");
    expect(replacement).toHaveBeenCalledExactlyOnceWith("ip");
    expect(await transform(await factory(), input)).toBe("[REDACTED_PHONE]");
    expect(await transform(await factory({ detectors: ["phone"] }), input)).toBe("[REDACTED_PHONE]");
    expect(await transform(await factory({ detectors: [] }), input)).toBe(input);
  });

  it("validates IBAN mod-97, case and maximum length without redacting near misses", async () => {
    const middleware = await factory({ detectors: ["iban"] });
    // Last two fixtures exercise the specified generic 30-character BBAN limit, not a country registry.
    const longest = "GB16" + "A".repeat(30);
    const tooLong = "GB33" + "A".repeat(31);
    const valid = `GB82WEST12345698765432; DE89370400440532013000; gb82west12345698765432; ${longest}`;
    expect(await transform(middleware, valid)).toBe(Array(4).fill("[REDACTED_IBAN]").join("; "));
    const invalid = `GB83WEST12345698765432; DE88370400440532013000; XGB82WEST12345698765432; ${tooLong}`;
    expect(await transform(middleware, invalid)).toBe(invalid);
    const lowercase = "gb82west12345698765432";
    expect(await transform(await factory({ strategy: "hash", detectors: ["iban"] }), lowercase)).toBe(hash("iban", lowercase));
  });

  it("keeps custom redact replacements literal, single-pass, and selected by kind", async () => {
    const replacement = vi.fn((kind: Kind) => `${kind}:$&:person@example.com:1.2.3.4`);
    const middleware = await factory({ detectors: ["email", "phone", "card", "ip", "iban"], replacement });
    expect(await transform(middleware, fixtures.map(({ value }) => value).join("; ")))
      .toBe(fixtures.map(({ kind }) => `${kind}:$&:person@example.com:1.2.3.4`).join("; "));
    expect(replacement.mock.calls.map(([kind]) => kind)).toEqual(fixtures.map(({ kind }) => kind));
  });

  it("preserves typed legacy replacements while checking explicitly selected kinds", async () => {
    const { piiRedactionMiddleware } = await import("./prebuilt-middleware.js");
    type LegacyKind = "email" | "phone" | "card";
    const replacement = vi.fn((kind: LegacyKind) => `legacy:${kind}`);
    const legacyOptions: PiiRedactionMiddlewareOptions = { replacement };
    expect(await transform(piiRedactionMiddleware(legacyOptions), "person@example.com")).toBe("legacy:email");
    expect(await transform(piiRedactionMiddleware({ replacement }), "person@example.com")).toBe("legacy:email");
    piiRedactionMiddleware({ replacement: (kind) => {
      expectTypeOf(kind).toEqualTypeOf<LegacyKind>();
      return kind;
    } });
    const extendedOptions: PiiRedactionMiddlewareOptions<Kind> = {
      detectors: ["ip", "iban"],
      replacement: (kind) => {
        expectTypeOf(kind).toEqualTypeOf<Kind>();
        return `extended:${kind}`;
      }
    };
    expect(await transform(piiRedactionMiddleware(extendedOptions), "192.168.10.25; GB82WEST12345698765432"))
      .toBe("extended:ip; extended:iban");
    expect(await transform(piiRedactionMiddleware({ detectors: ["ip"], replacement: (kind) => {
      expectTypeOf(kind).toEqualTypeOf<LegacyKind | "ip">();
      return `selected:${kind}`;
    } }), "1) 192.168.10.25")).toBe("1) selected:ip");
    // Compile-only negative cases, checked by the strict fixture alongside these tests.
    if (false) {
      // @ts-expect-error A legacy callback cannot handle an explicitly enabled IP detector.
      piiRedactionMiddleware({ detectors: ["ip"], replacement });
      // @ts-expect-error Nor can it handle an explicitly enabled IBAN detector.
      piiRedactionMiddleware({ detectors: ["iban"], replacement });
      // @ts-expect-error Callback inference must not erase an enabled kind.
      piiRedactionMiddleware({ detectors: ["ip", "iban"], replacement: (kind: LegacyKind | "ip") => kind });
      // @ts-expect-error Missing detectors still enables all legacy defaults.
      piiRedactionMiddleware({ replacement: (kind: "email") => kind });
    }
  });

  it("masks only text parts and user input, preserving metadata and structured payloads", async () => {
    const value = "person@example.com";
    const event: ContentPart = { type: "event", name: "private", payload: { value } };
    const input = request([{ type: "text", text: value }, event]);
    input.messages.push({ role: "system", content: value }, { role: "assistant", content: value }, { role: "tool", content: value });
    const before = structuredClone(input);
    const middleware = await factory({ strategy: "mask", applyTo: ["input", "output", "toolResult"], structuredToolResults: false });
    const edited = await middleware.beforeModel?.(input, context);
    expect(edited?.messages[0]!.content).toEqual([{ type: "text", text: mask(value) }, event]);
    expect(edited?.messages.slice(1)).toEqual(input.messages.slice(1));
    expect(input).toEqual(before);
    const response: ModelResponse = {
      content: [{ type: "text", text: value }, event],
      toolCalls: [{ id: "call", name: "lookup", arguments: { value } }], metadata: { value }, raw: { value }
    };
    const result = await middleware.afterModel?.(response, context);
    expect(result).toEqual({ ...response, content: [{ type: "text", text: mask(value) }, event] });
    expect(response.content).toEqual([{ type: "text", text: value }, event]);
    const structured = toolResult({ value });
    expect(await middleware.afterTool?.(structured, toolContext)).toBeUndefined();
  });

  it("honors output-only, empty boundaries and empty detectors without changing other boundaries", async () => {
    const value = "person@example.com";
    for (const options of [{ applyTo: [] }, { detectors: [], applyTo: ["input", "toolResult", "output"] }] satisfies Options[]) {
      const middleware = await factory({ ...options, strategy: "block" });
      for (const boundary of ["input", "toolResult", "output"] as const) expect(await transform(middleware, value, boundary)).toBe(value);
    }
    const middleware = await factory({ strategy: "hash", applyTo: ["output"] });
    expect(await transform(middleware, value)).toBe(value);
    expect(await transform(middleware, value, "toolResult")).toBe(value);
    expect(await transform(middleware, value, "output")).toBe(hash("email", value));
  });

  // ownField contract (own-fields.ts): a field only Object.prototype holds is absent; a field a class getter or an
  // Object.create base holds is the caller's own configuration or content.
  it("ignores options only Object.prototype holds, while honoring own, base-prototype and class fields", async () => {
    const poison: Options = { detectors: [], applyTo: [], replacement: () => "inherited", name: "inherited", strategy: "block" };
    const keys = Object.keys(poison) as (keyof Options)[];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value: poison[key] });
      const middleware = await factory({});
      expect(middleware.name).toBe("pii-redaction");
      expect(await transform(middleware, "person@example.com")).toBe("[REDACTED_EMAIL]");
      expect(await transform(middleware, "person@example.com", "toolResult")).toBe("[REDACTED_EMAIL]");
      const own = Object.defineProperty({} as Options, "strategy", { value: "mask", enumerable: true });
      expect(await transform(await factory(own), "person@example.com")).toBe(mask("person@example.com"));
      expect(await transform(await factory(Object.create({ strategy: "mask" }) as Options), "person@example.com")).toBe(mask("person@example.com"));
      class Configured { get strategy(): Strategy { return "mask"; } }
      expect(await transform(await factory(new Configured() as Options), "person@example.com")).toBe(mask("person@example.com"));
    } finally {
      keys.forEach((key, index) => {
        const descriptor = previous[index];
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
        else Object.defineProperty(Object.prototype, key, descriptor);
      });
    }
  });

  it("transforms message, part and response fields held by an Object.create base, keeping base-held role and type", async () => {
    const middleware = await factory({ applyTo: ["input", "toolResult", "output"] });
    const value = "person@example.com";
    const messages: Message[] = [
      Object.assign(Object.create({ role: "user" }) as Message, { content: value }),
      Object.assign(Object.create({ content: value }) as Message, { role: "user" }),
      { role: "user", content: [
        Object.assign(Object.create({ type: "text" }) as ContentPart, { text: value }),
        Object.assign(Object.create({ text: value }) as ContentPart, { type: "text" })
      ] }
    ];
    const result = await middleware.beforeModel?.({ ...request(""), messages }, context);
    expect(result?.messages[0]).toMatchObject({ role: "user", content: "[REDACTED_EMAIL]" });
    expect(result?.messages[1]).toMatchObject({ role: "user", content: "[REDACTED_EMAIL]" });
    const parts = result?.messages[2]?.content as ContentPart[];
    expect(parts).toHaveLength(2);
    for (const part of parts) expect(part).toMatchObject({ type: "text", text: "[REDACTED_EMAIL]" });
    expect((await middleware.afterModel?.(Object.create({ content: value }) as ModelResponse, context))?.content).toBe("[REDACTED_EMAIL]");
  });
});
