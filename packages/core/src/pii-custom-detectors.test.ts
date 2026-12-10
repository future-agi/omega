import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { RuntimeMiddleware, RuntimeMiddlewareContext, RuntimeMiddlewareToolResultContext } from "./runtime-middleware.js";
import type { AgentSpec, JsonValue, Message, ModelRequest, ToolResult } from "./types.js";

type Range = { start: number; end: number };
interface Options {
  detectors?: readonly string[];
  applyTo?: readonly ("input" | "toolResult" | "output")[];
  customDetectors?: Record<string, RegExp | ((text: string) => readonly Range[])>;
  strategy?: string | Record<string, string>;
  structuredToolResults?: boolean;
}

const agent: AgentSpec = { id: "pii", name: "PII fixture", instructions: "Answer.", model: "fixture", tools: [] };
const context = {} as RuntimeMiddlewareContext;
const toolContext = {} as RuntimeMiddlewareToolResultContext;
const request = (content: string): ModelRequest => ({ agent, messages: [{ role: "user", content } as Message], tools: [], modalities: ["text"] });
async function factory(options: Options): Promise<RuntimeMiddleware> {
  // Resolve at test time so the RED parent fails assertions, not collection.
  const module = await import("./prebuilt-middleware.js");
  return (module.piiRedactionMiddleware as (options: Options) => RuntimeMiddleware)(options);
}
async function input(middleware: RuntimeMiddleware, text: string): Promise<string> {
  const original = request(text);
  return String(((await middleware.beforeModel?.(original, context)) ?? original).messages[0]!.content);
}
async function tool(middleware: RuntimeMiddleware, content: JsonValue): Promise<JsonValue> {
  const original: ToolResult = { id: "t1", name: "lookup", ok: true, content };
  return ((await middleware.afterTool?.(original, toolContext)) ?? original).content;
}

describe("PII custom detectors, per-kind strategy, structured tool results", () => {
  it("redacts a custom RegExp kind to [REDACTED_<KIND>]", async () => {
    const middleware = await factory({ customDetectors: { ssn: /\b\d{3}-\d{2}-\d{4}\b/ } });
    expect(await input(middleware, "id 123-45-6789 ok")).toBe("id [REDACTED_SSN] ok");
  });

  it("masks function detector ranges keeping the last four characters", async () => {
    const middleware = await factory({
      strategy: "mask",
      customDetectors: { api_key: (text) => { const start = text.indexOf("sk_live_"); return start < 0 ? [] : [{ start, end: start + 12 }]; } }
    });
    expect(await input(middleware, "key sk_live_abcd!")).toBe("key ********abcd!");
  });

  it("applies a per-kind strategy map with a * fallback", async () => {
    const hashed = `email:${createHash("sha256").update("a@b.co").digest("hex").slice(0, 12)}`;
    const middleware = await factory({ strategy: { email: "hash", card: "block", "*": "redact" } });
    expect(await input(middleware, "mail a@b.co")).toBe(`mail ${hashed}`);
    expect(await input(middleware, "call +1 415 555 0100")).toBe("call [REDACTED_PHONE]");
    await expect(input(middleware, "pay 4111 1111 1111 1111")).rejects.toThrow("PII card blocked at input");
  });

  it("block errors name the kind and boundary only", async () => {
    const middleware = await factory({ customDetectors: { ssn: /\d{3}-\d{2}-\d{4}/ }, strategy: { ssn: "block" } });
    const error = await input(middleware, "secret 123-45-6789").then(() => undefined, (e: unknown) => e as Error);
    expect(error?.message).toBe("PII ssn blocked at input");
    expect(String(error?.stack)).not.toContain("123-45-6789");
  });

  it("rejects a catastrophic-backtracking RegExp at construction", async () => {
    await expect(factory({ customDetectors: { bad: /(a+)+$/ } })).rejects.toBeInstanceOf(TypeError);
  });

  it("normalises the global flag so repeated matches and reuse both work", async () => {
    const pattern = /\d{3}-\d{2}-\d{4}/y;
    const middleware = await factory({ customDetectors: { ssn: pattern } });
    expect(await input(middleware, "123-45-6789 and 987-65-4321")).toBe("[REDACTED_SSN] and [REDACTED_SSN]");
    expect(await input(middleware, "123-45-6789")).toBe("[REDACTED_SSN]");
  });

  it("redacts nested string leaves of structured tool results, leaving keys and numbers", async () => {
    const middleware = await factory({});
    expect(await tool(middleware, { rows: [{ email: "a@b.co", n: 5, ok: true }] }))
      .toEqual({ rows: [{ email: "[REDACTED_EMAIL]", n: 5, ok: true }] });
    expect(await tool(middleware, { "a@b.co": 1 })).toEqual({ "a@b.co": 1 });
  });

  it("leaves structured tool results alone with structuredToolResults false", async () => {
    const middleware = await factory({ structuredToolResults: false });
    expect(await tool(middleware, { rows: [{ email: "a@b.co" }] })).toEqual({ rows: [{ email: "a@b.co" }] });
    expect(await tool(middleware, "a@b.co")).toBe("[REDACTED_EMAIL]");
  });

  it("keeps a string strategy and the default options unchanged", async () => {
    const middleware = await factory({ strategy: "redact" });
    expect(await input(middleware, "a@b.co")).toBe("[REDACTED_EMAIL]");
  });

  it("rejects an invalid strategy with a TypeError", async () => {
    await expect(factory({ strategy: { email: "shred" } })).rejects.toBeInstanceOf(TypeError);
  });
});
