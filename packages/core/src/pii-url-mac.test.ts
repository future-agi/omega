import { createHash } from "node:crypto";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { PiiKind } from "./prebuilt-middleware.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext, RuntimeMiddlewareToolResultContext } from "./runtime-middleware.js";
import type { AgentSpec, Message, ModelRequest, ToolResult } from "./types.js";

// The opt-in "url" and "mac_address" detectors. Before they existed, the middleware ignored both names:
// URLs and MAC addresses passed through unchanged, so every positive case below fails on assertions.
type Kind = "email" | "phone" | "card" | "ip" | "iban" | "url" | "mac_address";
type Boundary = "input" | "toolResult" | "output";
type Strategy = "redact" | "mask" | "hash" | "block";
interface Options {
  detectors?: readonly Kind[];
  applyTo?: readonly Boundary[];
  strategy?: Strategy;
  replacement?: (kind: Kind) => string;
  name?: string;
}

const agent: AgentSpec = { id: "pii", name: "PII fixture", instructions: "Answer.", model: "fixture", tools: [] };
const context = {} as RuntimeMiddlewareContext; // These stateless hooks do not use runtime context.
const toolContext = {} as RuntimeMiddlewareToolResultContext;
const request = (content: Message["content"]): ModelRequest => ({
  agent, messages: [{ role: "user", content }], tools: [], modalities: ["text"]
});
const toolResult = (content: ToolResult["content"]): ToolResult => ({ id: "lookup-1", name: "lookup", ok: true, content });
async function factory(options: Options = {}): Promise<RuntimeMiddleware> {
  // Import at test time, so a build without these kinds fails assertions rather than module loading.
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
const fixtures: readonly { kind: "url" | "mac_address"; value: string }[] = [
  { kind: "url", value: "https://example.com/path?q=1" },
  { kind: "url", value: "http://example.com:8080/a/b#top" },
  { kind: "url", value: "www.example.org/docs" },
  { kind: "mac_address", value: "00:1A:2B:3C:4D:5E" },
  { kind: "mac_address", value: "00-1a-2b-3c-4d-5e" }
];
const label = (kind: Kind): string => `[REDACTED_${kind.toUpperCase()}]`;
const mask = (text: string): string => "*".repeat(Math.max(0, text.length - 4)) + text.slice(-4);
const hash = (kind: Kind, text: string): string => `${kind}:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
const boundaries = ["input", "toolResult", "output"] as const;

describe("PII url and mac_address detectors", () => {
  for (const { kind, value } of fixtures) {
    for (const strategy of ["redact", "mask", "hash"] as const) {
      it(`${strategy} transforms the complete ${kind} match ${value} at every selected boundary`, async () => {
        const middleware = await factory({ strategy, detectors: [kind], applyTo: [...boundaries] });
        const expected = strategy === "mask" ? mask(value) : strategy === "hash" ? hash(kind, value) : label(kind);
        for (const boundary of boundaries) {
          expect(await transform(middleware, `Value: ${value}; again: ${value}!`, boundary))
            .toBe(`Value: ${expected}; again: ${expected}!`);
        }
      });
    }
    it(`block rejects the ${kind} ${value} at each boundary without disclosing it`, async () => {
      const replacement = vi.fn(() => value);
      const middleware = await factory({ strategy: "block", detectors: [kind], applyTo: [...boundaries], replacement });
      for (const boundary of boundaries) {
        const outcome = await transform(middleware, `private-context ${value}`, boundary).then(() => undefined, (error: unknown) => error);
        expect(outcome).toBeInstanceOf(Error);
        const error = outcome as Error;
        expect(error.message).toBe(`PII ${kind} blocked at ${boundary}`);
        expect(String(error)).not.toContain(value);
        expect(error.stack).not.toContain(value);
      }
      expect(replacement).not.toHaveBeenCalled();
    });
  }

  it("keeps trailing punctuation, quotes and unbalanced closing parentheses out of a URL match", async () => {
    const middleware = await factory({ detectors: ["url"] });
    const input = [
      "Docs at https://example.com/a.",
      "See (https://example.com/b), or www.example.org/c?!",
      "Quoted \"https://example.com/d\"; 'https://example.com/e';",
      "Wiki https://en.wikipedia.org/wiki/Foo_(bar). Host www.example.com: up",
      "<https://example.com/f> [https://example.com/g]"
    ].join(" ");
    const url = label("url");
    expect(await transform(middleware, input)).toBe([
      `Docs at ${url}.`,
      `See (${url}), or ${url}?!`,
      `Quoted "${url}"; '${url}';`,
      `Wiki ${url}. Host ${url}: up`,
      `<${url}> [${url}]`
    ].join(" "));
    // Mask and hash see only the trimmed URL.
    expect(await transform(await factory({ detectors: ["url"], strategy: "hash" }), "(https://example.com/b),"))
      .toBe(`(${hash("url", "https://example.com/b")}),`);
    expect(await transform(await factory({ detectors: ["url"], strategy: "mask" }), "Go to www.example.org/c."))
      .toBe(`Go to ${mask("www.example.org/c")}.`);
  });

  it("keeps square brackets in a URL path or query, but not an unbalanced closing one", async () => {
    const middleware = await factory({ detectors: ["url"] });
    const url = label("url");
    expect(await transform(middleware, "Open https://example.com/q?ids[]=1&token=abc now"))
      .toBe(`Open ${url} now`);
    expect(await transform(await factory({ detectors: ["url"], strategy: "hash" }), "[see https://example.com/a?x[0]=1&y=2].")
      ).toBe(`[see ${hash("url", "https://example.com/a?x[0]=1&y=2")}].`);
    expect(await transform(middleware, "[www.example.org/list?tags[]=a], (https://example.com/p[1])"))
      .toBe(`[${url}], (${url})`);
  });

  it("trims long runs of closing parentheses and punctuation in linear time", async () => {
    const middleware = await factory({ detectors: ["url"] });
    const url = label("url");
    const closing = ")".repeat(200_000);
    const mixed = ".)".repeat(100_000);
    const started = performance.now();
    expect(await transform(middleware, `http://a${closing}`)).toBe(url + closing);
    expect(await transform(middleware, `http://a/b(c)${mixed}`)).toBe(url + mixed);
    // One opening parenthesis keeps exactly one closing one, with the "." before it.
    expect(await transform(middleware, `http://a/b(c${mixed}`)).toBe(url + mixed.slice(2));
    // A generous bound: trimming that re-scans the match for every closing parenthesis takes minutes here.
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("matches one URL token at a time, never a whole sentence", async () => {
    const middleware = await factory({ detectors: ["url"] });
    expect(await transform(middleware, "visit https://example.com/a then www.example.org now, ok?"))
      .toBe(`visit ${label("url")} then ${label("url")} now, ok?`);
    expect(await transform(middleware, "HTTPS://EXAMPLE.COM/X and WWW.EXAMPLE.ORG"))
      .toBe(`${label("url")} and ${label("url")}`);
  });

  it("does not treat email addresses as URLs, nor URLs holding an @ as email addresses", async () => {
    const emails = "jane@example.com, www.jane@example.com, jane@www.example.com";
    // These two checks pass without the url detector too: they keep email addresses out of the URL pattern.
    expect(await transform(await factory({ detectors: ["url"] }), emails)).toBe(emails);
    const both = await factory({ detectors: ["url", "email"] });
    expect(await transform(both, emails)).toBe(Array(3).fill(label("email")).join(", "));
    // Only this check fails without the url detector: the URLs are left alone, and pw@example.com inside one
    // is redacted as an email address.
    expect(await transform(both, "https://example.com/@jane and https://user:pw@example.com/x; mail jane@www.example.com"))
      .toBe(`${label("url")} and ${label("url")}; mail ${label("email")}`);
  });

  it("leaves URL near misses alone", async () => {
    // These pass before the url detector too: they keep the new pattern from over-matching.
    const nearMisses = "http:// alone; xhttps://example.com; foo.www.example.com; www.localhost; wwwexample.com; ftp://example.com";
    expect(await transform(await factory({ detectors: ["url"] }), nearMisses)).toBe(nearMisses);
  });

  it("matches MAC addresses with one consistent separator and clear edges", async () => {
    const middleware = await factory({ detectors: ["mac_address"] });
    const mac = label("mac_address");
    expect(await transform(middleware, "MAC:00:1A:2B:3C:4D:5E, (aa-bb-cc-dd-ee-ff). 00:1A:2B:3C:4D:5E:"))
      .toBe(`MAC:${mac}, (${mac}). ${mac}:`);
  });

  it("does not match mixed separators, seven pairs, compact hex or partial runs", async () => {
    // These pass before the mac_address detector too: they keep the new pattern from over-matching.
    const nearMisses = [
      "00:1A:2B-3C:4D:5E", "00-1A-2B-3C-4D:5E", "00:1A:2B:3C:4D:5E:6F", "00-1A-2B-3C-4D-5E-6F",
      "001A2B3C4D5E", "00:1A:2B:3C:4D", "x00:1A:2B:3C:4D:5E", "00:1A:2B:3C:4D:5Ex", "0G:1A:2B:3C:4D:5E", "000:1A:2B:3C:4D:5E"
    ].join("; ");
    expect(await transform(await factory({ detectors: ["mac_address"] }), nearMisses)).toBe(nearMisses);
  });

  it("never labels a numeric match as a MAC address, and keeps phone and card handling for near misses", async () => {
    const nearMisses = [
      "00-11-22-33-44-55-AB", "AB-00-11-22-33-44-55", "00-11-22-33-44-55-66", "00:11:22:33:44:55:66",
      "41-55-55-01-00-12-34", "4111-1111-1111-1111", "41-11-11-11-11-11-11-11"
    ];
    // Without phone or card, nothing here is redacted. Before, the first two came back as
    // "[REDACTED_MAC_ADDRESS]-AB" and "AB-[REDACTED_MAC_ADDRESS]": the label followed the text's shape.
    const macOnly = await factory({ detectors: ["mac_address"] });
    for (const text of nearMisses) expect(await transform(macOnly, text)).toBe(text);
    const withNumbers = await factory({ detectors: ["mac_address", "phone", "card"] });
    const numbersOnly = await factory({ detectors: ["phone", "card"] });
    for (const text of nearMisses) {
      const result = await transform(withNumbers, text);
      expect(result).not.toContain(label("mac_address"));
      expect(result).toBe(await transform(numbersOnly, text));
    }
    expect(await transform(withNumbers, "00-11-22-33-44-55-AB")).toBe(`${label("phone")}-AB`);
    expect(await transform(withNumbers, "4111-1111-1111-1111")).toBe(label("card"));
    // Six all-digit pairs with one separator are a MAC address once the detector is on.
    expect(await transform(withNumbers, "41-55-55-01-00-12")).toBe(label("mac_address"));
    expect(await transform(numbersOnly, "41-55-55-01-00-12")).toBe(label("phone"));
  });

  it("prefers a MAC address over the numeric fallback, without consuming a numeric prefix", async () => {
    const middleware = await factory({ detectors: ["mac_address", "phone"] });
    const mac = label("mac_address");
    // Before the mac_address detector, the all-digit dashed form was a phone and the prefixed forms were left alone.
    expect(await transform(middleware, "00-11-22-33-44-55")).toBe(mac);
    expect(await transform(middleware, "12 00:1A:2B:3C:4D:5E")).toBe(`12 ${mac}`);
    expect(await transform(middleware, "1) 00:1A:2B:3C:4D:5E")).toBe(`1) ${mac}`);
    expect(await transform(middleware, "123-00-11-22-33-44-55")).toBe(`123-${mac}`);
    expect(await transform(middleware, "phone +1 (415) 555-0100")).toBe(`phone ${label("phone")}`);
    // An opening parenthesis must not let the numeric fallback take the first pair, or the whole run as a phone.
    expect(await transform(middleware, "(00-11-22-33-44-55)")).toBe(`(${mac})`);
    for (const detectors of [["mac_address"], ["mac_address", "ip", "phone"]] satisfies Kind[][]) {
      expect(await transform(await factory({ detectors }), "(00:1A:2B:3C:4D:5E) (00-11-22-33-44-55)")).toBe(`(${mac}) (${mac})`);
    }
  });

  it("leaves URLs and MAC addresses untouched by default and when only the older kinds are selected", async () => {
    // A control: this passes before and after the new detectors, which are opt-in only.
    const input = "Visit https://example.com/a or www.example.org; MAC 00:1A:2B:3C:4D:5E; mail person@example.com; 00-11-22-33-44-55";
    const expected = `Visit https://example.com/a or www.example.org; MAC 00:1A:2B:3C:4D:5E; mail ${label("email")}; ${label("phone")}`;
    expect(await transform(await factory(), input)).toBe(expected);
    expect(await transform(await factory(), input, "output")).toBe(input);
    expect(await transform(await factory({ detectors: ["email", "phone", "card", "ip", "iban"] }), input)).toBe(expected);
  });

  it("types the new kinds as opt-in detectors with a matching replacement callback", async () => {
    // Before the new kinds, "url" and "mac_address" were not PiiKind values: this does not compile, and
    // the runtime checks fail because nothing is redacted.
    const { piiRedactionMiddleware } = await import("./prebuilt-middleware.js");
    expect(await transform(piiRedactionMiddleware<PiiKind>({ detectors: ["url", "mac_address"] }), "https://example.com 00:1A:2B:3C:4D:5E"))
      .toBe(`${label("url")} ${label("mac_address")}`);
    type LegacyKind = "email" | "phone" | "card";
    expect(await transform(piiRedactionMiddleware({ detectors: ["url", "mac_address"], replacement: (kind) => {
      expectTypeOf(kind).toEqualTypeOf<LegacyKind | "url" | "mac_address">();
      return `selected:${kind}`;
    } }), "www.example.org 00-1a-2b-3c-4d-5e")).toBe("selected:url selected:mac_address");
    piiRedactionMiddleware({ replacement: (kind) => {
      expectTypeOf(kind).toEqualTypeOf<LegacyKind>();
      return kind;
    } });
    // Compile-only negative cases.
    if (false) {
      const legacy = (kind: LegacyKind): string => kind;
      // @ts-expect-error A legacy callback cannot handle an explicitly enabled URL detector.
      piiRedactionMiddleware({ detectors: ["url"], replacement: legacy });
      // @ts-expect-error Nor can it handle an explicitly enabled MAC address detector.
      piiRedactionMiddleware({ detectors: ["mac_address"], replacement: legacy });
    }
  });
});
