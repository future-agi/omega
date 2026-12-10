import { describe, expect, it } from "vitest";

import {
  createBraveSearchPort,
  createExaSearchPort,
  createFirecrawlSearchPort,
  createParallelSearchPort,
  createWebSearchTool,
  createYouSearchPort,
  type WebSearchPort
} from "./web-research.js";
import {
  createDuckDuckGoSearchPort,
  createGoogleSearchPort,
  createPerplexitySearchPort,
  createSearxngSearchPort,
  createTavilySearchPort,
  type SearchFetch
} from "./web-search-providers.js";

/**
 * Every search provider, driven through the same recorded-response table: result shape and order, the
 * count clamp (and the request that carries it), HTTP failures, a body that is not JSON, a body of the
 * wrong shape, results without a link, and the request deadline. No network: the provider's own
 * parser runs against a recorded reply.
 */

interface Hit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

interface Seen {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
  signal: AbortSignal | undefined;
}

interface Provider {
  readonly name: string;
  /** The largest count the provider asks for or returns. */
  readonly cap: number;
  /** Builds the provider's port over a fetch. */
  make(fetchImpl: SearchFetch): WebSearchPort;
  /** The provider's reply for these hits. A hit with url "" is a result with no link. */
  reply(hits: readonly Hit[]): unknown;
  /** Replies whose result list is present but is not a list: a malformed reply. */
  wrong: readonly unknown[];
  /** Replies where the result list is absent or null: a real empty answer. */
  empty: readonly unknown[];
  /** What the request says about how many results it wants. */
  requested(seen: Seen): number | undefined;
}

const KEY = "test-key";
const num = (value: string | null | undefined): number | undefined => (value === null || value === undefined ? undefined : Number(value));

const PROVIDERS: readonly Provider[] = [
  {
    name: "brave", cap: 20,
    make: (fetchImpl) => createBraveSearchPort({ apiKey: KEY, fetchImpl }),
    reply: (hits) => ({ web: { results: hits.map((h) => ({ title: h.title, url: h.url, description: h.snippet })) } }),
    wrong: [{ web: { results: "none" } }, { web: { results: 5 } }],
    empty: [{ web: null }, {}],
    requested: (s) => num(new URL(s.url).searchParams.get("count"))
  },
  {
    name: "parallel", cap: 20,
    make: (fetchImpl) => createParallelSearchPort({ apiKey: KEY, fetchImpl }),
    reply: (hits) => ({ results: hits.map((h) => ({ title: h.title, url: h.url, excerpts: [h.snippet] })) }),
    wrong: [{ results: "none" }, { results: { a: 1 } }],
    empty: [{}],
    requested: () => undefined
  },
  {
    name: "firecrawl", cap: 20,
    make: (fetchImpl) => createFirecrawlSearchPort({ apiKey: KEY, fetchImpl }),
    reply: (hits) => ({ data: { web: hits.map((h) => ({ title: h.title, url: h.url, description: h.snippet })) } }),
    wrong: [{ data: { web: "none" } }],
    empty: [{ data: null }, {}],
    requested: (s) => (JSON.parse(s.body) as { limit?: number }).limit
  },
  {
    name: "exa", cap: 20,
    make: (fetchImpl) => createExaSearchPort({ apiKey: KEY, fetchImpl }),
    reply: (hits) => ({ results: hits.map((h) => ({ title: h.title, url: h.url, text: h.snippet })) }),
    wrong: [{ results: "none" }, { results: 7 }],
    empty: [{}],
    requested: (s) => (JSON.parse(s.body) as { numResults?: number }).numResults
  },
  {
    name: "you", cap: 20,
    make: (fetchImpl) => createYouSearchPort({ apiKey: KEY, fetchImpl }),
    reply: (hits) => ({ results: { web: hits.map((h) => ({ title: h.title, url: h.url, description: h.snippet })) } }),
    wrong: [{ results: { web: "none" } }],
    empty: [{ results: null }, {}],
    requested: (s) => num(new URL(s.url).searchParams.get("count"))
  },
  {
    name: "google", cap: 10,
    make: (fetchImpl) => createGoogleSearchPort({ apiKey: KEY, cx: "cx-1", fetchImpl }),
    reply: (hits) => ({ items: hits.map((h) => ({ title: h.title, link: h.url, snippet: h.snippet })) }),
    wrong: [{ items: "none" }, { items: { a: 1 } }],
    empty: [{}],
    requested: (s) => num(new URL(s.url).searchParams.get("num"))
  },
  {
    name: "tavily", cap: 20,
    make: (fetchImpl) => createTavilySearchPort({ apiKey: KEY, fetchImpl }),
    reply: (hits) => ({ results: hits.map((h) => ({ title: h.title, url: h.url, content: h.snippet })) }),
    wrong: [{ results: "none" }, { results: 3 }],
    empty: [{}],
    requested: (s) => (JSON.parse(s.body) as { max_results?: number }).max_results
  },
  {
    name: "searxng", cap: 20,
    make: (fetchImpl) => createSearxngSearchPort({ baseUrl: "https://searx.example/", fetchImpl }),
    reply: (hits) => ({ results: hits.map((h) => ({ title: h.title, url: h.url, content: h.snippet })) }),
    wrong: [{ results: "none" }, { results: 3 }],
    empty: [{}],
    requested: () => undefined
  },
  {
    name: "perplexity", cap: 20,
    make: (fetchImpl) => createPerplexitySearchPort({ apiKey: KEY, fetchImpl }),
    reply: (hits) => ({ search_results: hits.map((h) => ({ title: h.title, url: h.url, snippet: h.snippet })) }),
    wrong: [],
    empty: [{ search_results: "none", citations: "none" }, { citations: { a: 1 } }, {}],
    requested: () => undefined
  }
];

const HITS: readonly Hit[] = Array.from({ length: 30 }, (_, i) => ({ title: `Title ${i}`, url: `https://example.com/p/${i}`, snippet: `Snippet ${i}` }));

function recorder(body: unknown, init: { ok?: boolean; status?: number; badJson?: boolean } = {}): { fetchImpl: SearchFetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl: SearchFetch = async (url, request) => {
    seen.push({ url, method: request?.method ?? "GET", body: request?.body ?? "", headers: request?.headers ?? {}, signal: request?.signal });
    const ok = init.ok ?? true;
    return {
      ok,
      status: init.status ?? (ok ? 200 : 500),
      json: async () => {
        if (init.badJson === true) throw new SyntaxError("Unexpected token < in JSON");
        return body;
      },
      text: async () => (typeof body === "string" ? body : JSON.stringify(body))
    };
  };
  return { fetchImpl, seen };
}

describe.each(PROVIDERS)("search provider $name", (provider) => {
  it("returns title, url and snippet for each hit, in the provider's order, up to the count asked", async () => {
    const { fetchImpl } = recorder(provider.reply(HITS.slice(0, 4)));
    const results = await provider.make(fetchImpl).search("omega", { count: 3 });
    expect(results.map((r) => r.url)).toEqual(HITS.slice(0, 3).map((h) => h.url));
    expect(results.map((r) => r.title)).toEqual(HITS.slice(0, 3).map((h) => h.title));
    for (const result of results) expect(result.snippet).toMatch(/^Snippet \d/);
  });

  it("clamps the count: an absurd count never asks for or returns more than the provider's cap, and a count of 0 still asks for one", async () => {
    const big = recorder(provider.reply(HITS));
    const many = await provider.make(big.fetchImpl).search("omega", { count: 1000 });
    expect(many.length).toBeLessThanOrEqual(provider.cap);
    const asked = provider.requested(big.seen[0]!);
    if (asked !== undefined) expect(asked).toBe(provider.cap);
    const zero = recorder(provider.reply(HITS));
    const one = await provider.make(zero.fetchImpl).search("omega", { count: 0 });
    expect(one.length).toBe(1);
    const askedOne = provider.requested(zero.seen[0]!);
    if (askedOne !== undefined) expect(askedOne).toBe(1);
  });

  it.each([401, 403, 429, 500, 503])("throws on HTTP %i with the status in the message, never returning results", async (status) => {
    const { fetchImpl } = recorder({ error: "nope" }, { ok: false, status });
    await expect(provider.make(fetchImpl).search("omega")).rejects.toThrow(new RegExp(String(status)));
  });

  it("rejects when the body is not JSON instead of returning an empty list as if the search had found nothing", async () => {
    const { fetchImpl } = recorder("<html>blocked</html>", { badJson: true });
    await expect(provider.make(fetchImpl).search("omega")).rejects.toThrow();
  });

  it("reads an absent result list as a real empty answer", async () => {
    for (const empty of provider.empty) {
      const { fetchImpl } = recorder(empty);
      await expect(provider.make(fetchImpl).search("omega")).resolves.toEqual([]);
    }
  });

  it("rejects a result list that is present but not a list, so web_search reports a failure", async () => {
    for (const wrong of provider.wrong) {
      const { fetchImpl } = recorder(wrong);
      await expect(provider.make(fetchImpl).search("omega")).rejects.toThrow(/malformed reply/);
    }
  });

  it("a blank entry never uses up a slot (count 2 over [A, blank, B, C] gives A and B)", async () => {
    const hits: Hit[] = [HITS[0]!, { title: "No link", url: "", snippet: "x" }, HITS[1]!, HITS[2]!];
    const { fetchImpl } = recorder(provider.reply(hits));
    const results = await provider.make(fetchImpl).search("omega", { count: 2 });
    expect(results.map((r) => r.url)).toEqual([HITS[0]!.url, HITS[1]!.url]);
  });

  it("drops a result that has no link (nothing to cite) and keeps the others", async () => {
    const hits: Hit[] = [HITS[0]!, { title: "No link", url: "", snippet: "x" }, HITS[1]!];
    const { fetchImpl } = recorder(provider.reply(hits));
    const results = await provider.make(fetchImpl).search("omega", { count: 5 });
    expect(results.map((r) => r.url)).toEqual([HITS[0]!.url, HITS[1]!.url]);
  });

  it("sends the request with a deadline signal", async () => {
    const { fetchImpl, seen } = recorder(provider.reply(HITS.slice(0, 1)));
    await provider.make(fetchImpl).search("omega");
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("encodes a hostile query exactly once (the request carries it and nothing else is injected)", async () => {
    const query = 'a&b=c "quoted" #frag ünï 世界';
    const { fetchImpl, seen } = recorder(provider.reply(HITS.slice(0, 1)));
    await provider.make(fetchImpl).search(query);
    const request = seen[0]!;
    const carried = request.method === "GET" ? new URL(request.url).searchParams : undefined;
    if (carried !== undefined) {
      const value = carried.get("q") ?? carried.get("query");
      expect(value).toBe(query);
      expect([...carried.keys()].filter((k) => k === "b")).toEqual([]);
    } else {
      expect(request.body).toContain(JSON.stringify(query).slice(1, -1));
    }
  });
});

describe("search provider construction is fail-closed", () => {
  it.each([
    ["brave", () => createBraveSearchPort({ apiKey: "  " })],
    ["parallel", () => createParallelSearchPort({ apiKey: "" })],
    ["firecrawl", () => createFirecrawlSearchPort({ apiKey: "" })],
    ["exa", () => createExaSearchPort({ apiKey: "" })],
    ["you", () => createYouSearchPort({ apiKey: "" })],
    ["google without cx", () => createGoogleSearchPort({ apiKey: "k", cx: " " })],
    ["tavily", () => createTavilySearchPort({ apiKey: "" })],
    ["searxng", () => createSearxngSearchPort({ baseUrl: "  " })],
    ["perplexity", () => createPerplexitySearchPort({ apiKey: "" })]
  ])("%s refuses an empty credential at construction", (_name, build) => {
    expect(build).toThrow(/required/);
  });
});

describe("provider-specific request and parse details", () => {
  it("google sends the key and engine id as query parameters; searxng strips trailing slashes and asks for JSON", async () => {
    const g = recorder({ items: [] });
    await createGoogleSearchPort({ apiKey: "K", cx: "CX", fetchImpl: g.fetchImpl }).search("q");
    const params = new URL(g.seen[0]!.url).searchParams;
    expect([params.get("key"), params.get("cx"), params.get("q")]).toEqual(["K", "CX", "q"]);
    const s = recorder({ results: [] });
    await createSearxngSearchPort({ baseUrl: "https://searx.example///", fetchImpl: s.fetchImpl }).search("q");
    expect(s.seen[0]!.url).toBe("https://searx.example/search?q=q&format=json");
  });

  it("perplexity falls back to the citations list with host-derived titles, and ignores non-string citations", async () => {
    const { fetchImpl } = recorder({ citations: ["https://a.example/x", 5, "", "https://b.example/y"], choices: [{ message: { content: "The answer." } }] });
    const results = await createPerplexitySearchPort({ apiKey: "k", fetchImpl }).search("q");
    expect(results).toEqual([
      { title: "a.example", url: "https://a.example/x", snippet: "The answer." },
      { title: "b.example", url: "https://b.example/y", snippet: "The answer." }
    ]);
  });

  it("duckduckgo flattens grouped topics, de-duplicates links and unwraps redirect links from the HTML page", async () => {
    const replies: Record<string, unknown> = {
      "https://api.duckduckgo.com/": {
        AbstractText: "Node.js is a runtime.", AbstractURL: "https://nodejs.org/", Heading: "Node.js",
        Results: [{ FirstURL: "https://nodejs.org/", Text: "Node.js - official" }],
        RelatedTopics: [{ Topics: [{ FirstURL: "https://en.wikipedia.org/wiki/Node.js", Text: "Node.js - wiki" }] }]
      }
    };
    const html = `<a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent("https://example.org/deep")}&rut=1">Deep &amp; page</a>
      <a class="result__snippet" href="x">A <b>bold</b> snippet</a>
      <a class="result__a" href="https://nodejs.org/">dup</a>`;
    const fetchImpl: SearchFetch = async (url) => {
      const base = url.split("?")[0]!;
      const isHtml = base.includes("html.duckduckgo.com");
      return { ok: true, status: 200, json: async () => replies[base], text: async () => (isHtml ? html : "") };
    };
    const results = await createDuckDuckGoSearchPort({ fetchImpl }).search("node", { count: 5 });
    expect(results.map((r) => r.url)).toEqual(["https://nodejs.org/", "https://en.wikipedia.org/wiki/Node.js", "https://example.org/deep"]);
    expect(results[0]).toMatchObject({ title: "Node.js", snippet: "Node.js is a runtime." });
    expect(results[2]).toMatchObject({ title: "Deep & page", snippet: "A bold snippet" });
  });

  it("duckduckgo fails closed when no endpoint answered; a reached no-results page is an honest empty list", async () => {
    const down = recorder({}, { ok: false, status: 503 });
    await expect(createDuckDuckGoSearchPort({ fetchImpl: down.fetchImpl }).search("q")).rejects.toThrow(/503/);
    const empty = recorder(`<div class="no-results">No  results.</div>`);
    await expect(createDuckDuckGoSearchPort({ fetchImpl: empty.fetchImpl }).search("q")).resolves.toEqual([]);
  });
});

describe("the web_search tool over a provider", () => {
  const ctx = {} as never;
  it("turns a malformed query into a repairable result and never calls the provider", async () => {
    let calls = 0;
    const tool = createWebSearchTool({ id: "p", search: async () => { calls += 1; return []; } });
    for (const query of ["", "   ", 7, null, undefined]) {
      const out = (await tool.execute({ query } as never, ctx)) as { ok: boolean; error: string };
      expect(out.ok).toBe(false);
      expect(out.error).toMatch(/query/);
    }
    expect(calls).toBe(0);
  });

  it("passes only title, url, snippet and age to the model, even when a provider returns more", async () => {
    const tool = createWebSearchTool({
      id: "p",
      search: async () => [{ title: "T", url: "https://a.example/", snippet: "S", age: "1d", secret: "leak" } as never]
    });
    const out = (await tool.execute({ query: "q" }, ctx)) as { ok: boolean; results: Array<Record<string, unknown>> };
    expect(out.ok).toBe(true);
    expect(out.results).toEqual([{ title: "T", url: "https://a.example/", snippet: "S", age: "1d" }]);
  });

  it("reports a provider error as ok:false with the status, so the agent can switch strategy", async () => {
    const { fetchImpl } = recorder({}, { ok: false, status: 402 });
    const tool = createWebSearchTool(createBraveSearchPort({ apiKey: "k", fetchImpl }), { retries: 0 });
    const out = (await tool.execute({ query: "q" }, ctx)) as { ok: boolean; error: string };
    expect(out).toMatchObject({ ok: false });
    expect(out.error).toMatch(/402/);
  });
});
