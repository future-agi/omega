import { describe, expect, it } from "vitest";
import { createDefaultWebSearchTool, resolveSearchProvider } from "./web-search-providers.js";

describe("context search provider", () => {
  it("resolves from CONTEXT_DEV_API_KEY and normalizes Context.dev search results", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody: Record<string, unknown> = {};

    const fetchImpl = async (
      input: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) => {
      seenUrl = input;
      seenAuth = init?.headers?.Authorization ?? "";
      seenBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            results: [
              {
                url: "https://docs.context.dev/search/web",
                title: "Search the web - Context.dev",
                description: "Find web pages and narrow them by domain, language, or date.",
              },
              {
                url: "https://stripe.com/docs/webhooks",
                title: "Webhooks",
              },
            ],
            next_cursor: null,
          };
        },
        async text() {
          return "";
        },
      };
    };

    const resolved = resolveSearchProvider({
      env: { CONTEXT_DEV_API_KEY: "ctxt-test-key" },
      preferred: "context",
      fetchImpl,
    });
    expect(resolved.providerId).toBe("context");
    expect(resolved.fallback).toBeUndefined();

    const tool = createDefaultWebSearchTool({
      env: { CONTEXT_DEV_API_KEY: "ctxt-test-key" },
      preferred: "context",
      fetchImpl,
    });
    const out = (await tool.execute({ query: "webhook verification", count: 4 })) as {
      ok: boolean;
      results: Array<{ title: string; url: string; snippet: string }>;
    };

    expect(out.ok).toBe(true);
    expect(seenUrl).toBe("https://api.context.dev/v1/search");
    expect(seenAuth).toBe("Bearer ctxt-test-key");
    expect(seenBody).toEqual({
      query: "webhook verification",
      index: { id: "web" },
      limit: 4,
    });
    expect(out.results).toEqual([
      {
        title: "Search the web - Context.dev",
        url: "https://docs.context.dev/search/web",
        snippet: "Find web pages and narrow them by domain, language, or date.",
      },
      {
        title: "Webhooks",
        url: "https://stripe.com/docs/webhooks",
        snippet: "",
      },
    ]);
  });

  it("falls back with CONTEXT_DEV_API_KEY hint when preferred=context has no key", () => {
    const resolved = resolveSearchProvider({ env: {}, preferred: "context" });
    expect(resolved.fallback).toBe(true);
    expect(resolved.note).toContain("CONTEXT_DEV_API_KEY");
  });

  it("fails closed with a payload-free HTTP status error on non-2xx responses", async () => {
    const tool = createDefaultWebSearchTool({
      env: { CONTEXT_DEV_API_KEY: "ctxt-secret" },
      preferred: "context",
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        async json() {
          return {};
        },
        async text() {
          return "internal error";
        },
      }),
    });

    const out = (await tool.execute({ query: "test" })) as { ok: boolean; error: string };
    expect(out.ok).toBe(false);
    expect(out.error).toContain("Context.dev search HTTP 500");
    expect(out.error).not.toContain("ctxt-secret");
  });
});
