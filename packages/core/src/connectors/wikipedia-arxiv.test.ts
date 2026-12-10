import { describe, expect, it } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import {
  WIKIPEDIA_ARXIV_LIMITS,
  WikipediaArxivError,
  createArxivTools,
  createWikipediaArxivTools,
  createWikipediaTools,
  parseArxivAtomFeed,
  type WikipediaArxivToolsOptions
} from "./wikipedia-arxiv.js";

// ---------------------------------------------------------------------------
// Fake transport: records every request, answers from a responder
// ---------------------------------------------------------------------------

interface RecordedRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal | undefined;
}

interface FakeAnswer {
  readonly status?: number;
  readonly body: string;
  readonly contentType?: string;
}

type Responder = (url: URL, request: RecordedRequest) => FakeAnswer | Promise<FakeAnswer>;

function fakeFetch(responder: Responder) {
  const requests: RecordedRequest[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const request: RecordedRequest = {
      method: (init?.method ?? "GET").toUpperCase(),
      url: new URL(input),
      headers,
      body: init?.body,
      signal: init?.signal ?? undefined
    };
    requests.push(request);
    const answer = await responder(request.url, request);
    return new Response(answer.body, {
      status: answer.status ?? 200,
      headers: { "content-type": answer.contentType ?? "application/json" }
    });
  };
  return { fetch, requests };
}

/** A fetch that never answers until its signal aborts. */
function hangingFetch() {
  const requests: RecordedRequest[] = [];
  const fetch = (input: string, init?: RequestInit): Promise<Response> => {
    requests.push({ method: init?.method ?? "GET", url: new URL(input), headers: {}, body: init?.body, signal: init?.signal ?? undefined });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) return;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  return { fetch, requests };
}

const context = {} as ToolExecutionContext;
const contextWith = (signal: AbortSignal) => ({ signal }) as unknown as ToolExecutionContext;

function toolNamed(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((tool) => tool.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
}

async function run(tools: readonly ToolDefinition[], name: string, input: JsonObject, ctx: ToolExecutionContext = context) {
  return await toolNamed(tools, name).execute(input, ctx) as JsonObject;
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

/** Spacing hooks that never wait: a manual clock that sleep advances. */
function manualClock(start = 1_000_000) {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
    sleeps
  };
}

function toolkit(responder: Responder, options: Omit<WikipediaArxivToolsOptions, "fetch"> = {}) {
  const fake = fakeFetch(responder);
  const clock = manualClock();
  const tools = createWikipediaArxivTools({ now: clock.now, sleep: clock.sleep, ...options, fetch: fake.fetch });
  return { tools, requests: fake.requests, clock };
}

// ---------------------------------------------------------------------------
// Recorded vendor bodies (shapes as the vendors send them)
// ---------------------------------------------------------------------------

const SEARCH_BODY = JSON.stringify({
  batchcomplete: true,
  continue: { sroffset: 2, continue: "-||" },
  query: {
    searchinfo: { totalhits: 4231 },
    search: [
      {
        ns: 0,
        title: "Alan Turing",
        pageid: 1208,
        size: 145000,
        wordcount: 17000,
        snippet: "<span class=\"searchmatch\">Alan</span> Mathison <span class=\"searchmatch\">Turing</span> was an English mathematician &amp; computer scientist",
        timestamp: "2026-11-01T10:00:00Z"
      },
      { ns: 0, title: "Turing machine", pageid: 30403, size: 80000, wordcount: 9000, snippet: "A &quot;Turing machine&quot; is", timestamp: "2026-10-01T10:00:00Z" }
    ]
  }
});

const SUMMARY_BODY = JSON.stringify({
  type: "standard",
  title: "Alan Turing",
  displaytitle: "<span>Alan Turing</span>",
  pageid: 1208,
  lang: "en",
  description: "English computer scientist (1912-1954)",
  extract: "Alan Mathison Turing was an English mathematician and computer scientist.",
  extract_html: "<p>Alan Mathison Turing was ...</p>",
  timestamp: "2026-11-01T10:00:00Z",
  thumbnail: { source: "https://upload.wikimedia.org/x.jpg", width: 320, height: 400 },
  content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Alan_Turing" }, mobile: { page: "https://en.m.wikipedia.org/wiki/Alan_Turing" } }
});

function extractBody(extract: string, extra: JsonObject = {}): string {
  return JSON.stringify({
    batchcomplete: true,
    query: {
      pages: [{ pageid: 1208, ns: 0, title: "Alan Turing", extract, fullurl: "https://en.wikipedia.org/wiki/Alan_Turing", ...extra }]
    }
  });
}

const ATOM_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <id>https://arxiv.org/api/abc</id>
  <title>arXiv Query: search_query=all:electron</title>
  <updated>2026-11-18T00:00:00-05:00</updated>`;

function atomFeed(entries: string, total = 1, start = 0, perPage = 10): string {
  return `${ATOM_HEAD}
  <opensearch:totalResults>${total}</opensearch:totalResults>
  <opensearch:startIndex>${start}</opensearch:startIndex>
  <opensearch:itemsPerPage>${perPage}</opensearch:itemsPerPage>
${entries}
</feed>`;
}

const PAPER_ENTRY = `
  <entry>
    <id>http://arxiv.org/abs/2101.00001v2</id>
    <updated>2021-02-03T04:05:06Z</updated>
    <published>2021-01-01T00:00:01Z</published>
    <title>Graph Neural
      Networks &amp; Friends</title>
    <summary>  We study graph neural networks.
  They work &lt;well&gt;.  </summary>
    <author><name>Ada Lovelace</name><arxiv:affiliation>Analytical Engines Ltd</arxiv:affiliation></author>
    <author><name>Alan Turing</name></author>
    <author>
      <name>Grace Hopper</name>
    </author>
    <arxiv:doi>10.1000/xyz123</arxiv:doi>
    <link title="doi" href="http://dx.doi.org/10.1000/xyz123" rel="related"/>
    <link href="http://arxiv.org/abs/2101.00001v2" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/2101.00001v2" rel="related" type="application/pdf"/>
    <arxiv:comment>12 pages, 3 figures</arxiv:comment>
    <arxiv:journal_ref>J. Graphs 1 (2021)</arxiv:journal_ref>
    <arxiv:primary_category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
    <category term="stat.ML" scheme="http://arxiv.org/schemas/atom"/>
  </entry>`;

const ERROR_FEED = atomFeed(`
  <entry>
    <id>http://arxiv.org/api/errors#incorrect_id_format_for_USERDATA-ID</id>
    <title>Error</title>
    <summary>incorrect id format for USERDATA-ID</summary>
    <updated>2026-11-18T00:00:00-05:00</updated>
    <link href="http://arxiv.org/api/errors#incorrect_id_format_for_USERDATA-ID" rel="alternate" type="text/html"/>
    <author><name>arXiv api core</name></author>
  </entry>`);

// ---------------------------------------------------------------------------
// Tool set and annotations
// ---------------------------------------------------------------------------

describe("createWikipediaArxivTools: the tool set", () => {
  it("returns the five read-only tools, and the per-service builders return their halves", () => {
    const fetch = fakeFetch(() => ({ body: "{}" })).fetch;
    expect(createWikipediaArxivTools({ fetch }).map((tool) => tool.name)).toEqual([
      "wikipedia_search", "wikipedia_summary", "wikipedia_extract", "arxiv_search", "arxiv_get_paper"
    ]);
    expect(createWikipediaTools({ fetch }).map((tool) => tool.name)).toEqual(["wikipedia_search", "wikipedia_summary", "wikipedia_extract"]);
    expect(createArxivTools({ fetch }).map((tool) => tool.name)).toEqual(["arxiv_search", "arxiv_get_paper"]);
    expect(createWikipediaArxivTools().length).toBe(5);
  });

  it("annotates every tool readOnly, openWorld, idempotent and low risk, with no auth and no approval policy", () => {
    for (const tool of createWikipediaArxivTools()) {
      expect(tool.annotations, tool.name).toMatchObject({ readOnly: true, openWorld: true, idempotent: true, risk: "low" });
      expect(tool.annotations?.destructive, tool.name).not.toBe(true);
      expect(tool.annotations?.auth ?? [], tool.name).toEqual([]);
      expect(tool.annotations?.approval, tool.name).toBeUndefined();
      expect(tool.description.length, tool.name).toBeGreaterThan(20);
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("publishes its caps and defaults", () => {
    expect(WIKIPEDIA_ARXIV_LIMITS).toMatchObject({
      timeoutMs: 15_000,
      arxivMinIntervalMs: 3_000,
      wikipediaSearchDefaultResults: 5,
      wikipediaSearchMaxResults: 20,
      wikipediaExtractDefaultChars: 8_000,
      wikipediaExtractMaxChars: 20_000,
      arxivSearchDefaultResults: 10,
      arxivSearchMaxResults: 50,
      arxivMaxStart: 10_000,
      arxivAbstractMaxChars: 5_000,
      arxivMaxAuthors: 50,
      responseMaxBytes: 4 * 1024 * 1024
    });
    expect(Object.isFrozen(WIKIPEDIA_ARXIV_LIMITS)).toBe(true);
  });

  it("refuses a User-Agent that could inject a header, and a bad option, when the tools are built", () => {
    expect(() => createWikipediaArxivTools({ userAgent: "bot\r\nX-Evil: 1" })).toThrow(TypeError);
    expect(() => createWikipediaArxivTools({ userAgent: "" })).toThrow(TypeError);
    expect(() => createWikipediaArxivTools({ language: "en/../x" })).toThrow(TypeError);
    expect(() => createWikipediaArxivTools({ timeoutMs: -1 })).toThrow(TypeError);
    expect(() => createWikipediaArxivTools({ arxivMinIntervalMs: Number.NaN })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// Wikipedia
// ---------------------------------------------------------------------------

describe("wikipedia_search", () => {
  it("sends one GET to the Action API with the polite headers and projects compact results", async () => {
    const { tools, requests } = toolkit(() => ({ body: SEARCH_BODY }));
    const result = await run(tools, "wikipedia_search", { query: "Alan Turing" });

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.body).toBeUndefined();
    expect(request.url.origin + request.url.pathname).toBe("https://en.wikipedia.org/w/api.php");
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      action: "query",
      list: "search",
      srsearch: "Alan Turing",
      srlimit: "5",
      sroffset: "0",
      srprop: "snippet|wordcount|timestamp",
      format: "json",
      formatversion: "2",
      origin: "*"
    });
    expect(request.headers["user-agent"]).toBe(WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent);
    expect(request.headers["api-user-agent"]).toBe(WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent);
    expect(request.headers.accept).toBe("application/json");
    expect(request.signal).toBeInstanceOf(AbortSignal);

    expect(result).toEqual({
      language: "en",
      query: "Alan Turing",
      totalHits: 4231,
      results: [
        {
          title: "Alan Turing",
          pageId: 1208,
          url: "https://en.wikipedia.org/wiki/Alan_Turing",
          snippet: "Alan Mathison Turing was an English mathematician & computer scientist",
          wordCount: 17000,
          timestamp: "2026-11-01T10:00:00Z"
        },
        {
          title: "Turing machine",
          pageId: 30403,
          url: "https://en.wikipedia.org/wiki/Turing_machine",
          snippet: "A \"Turing machine\" is",
          wordCount: 9000,
          timestamp: "2026-10-01T10:00:00Z"
        }
      ],
      nextOffset: 2
    });
  });

  it("caps the limit, passes the offset, and takes the language from the call or the options", async () => {
    const { tools, requests } = toolkit(() => ({ body: SEARCH_BODY }), { language: "de", userAgent: "my-bot/1.0 (ops@example.org)" });
    await run(tools, "wikipedia_search", { query: "x", limit: 500, offset: 40 });
    await run(tools, "wikipedia_search", { query: "x", language: "simple" });
    expect(requests[0]!.url.host).toBe("de.wikipedia.org");
    expect(requests[0]!.url.searchParams.get("srlimit")).toBe("20");
    expect(requests[0]!.url.searchParams.get("sroffset")).toBe("40");
    expect(requests[1]!.url.host).toBe("simple.wikipedia.org");
    expect(requests[1]!.headers["user-agent"]).toBe("my-bot/1.0 (ops@example.org)");
    expect(requests[1]!.headers["api-user-agent"]).toBe("my-bot/1.0 (ops@example.org)");
  });

  it("caps the offset and drops nextOffset past it", async () => {
    const body = JSON.stringify({ continue: { sroffset: 10_020 }, query: { searchinfo: { totalhits: 99_999 }, search: [] } });
    const { tools, requests } = toolkit(() => ({ body }));
    const result = await run(tools, "wikipedia_search", { query: "x", offset: 1_000_000 });
    expect(requests[0]!.url.searchParams.get("sroffset")).toBe(String(WIKIPEDIA_ARXIV_LIMITS.wikipediaSearchMaxOffset));
    expect(result.nextOffset).toBeUndefined();
    expect(result.results).toEqual([]);
  });

  it("refuses a bad query or language before any request", async () => {
    const { tools, requests } = toolkit(() => ({ body: SEARCH_BODY }));
    await expect(run(tools, "wikipedia_search", { query: "  " })).rejects.toThrow(TypeError);
    await expect(run(tools, "wikipedia_search", { query: "x".repeat(301) })).rejects.toThrow(TypeError);
    await expect(run(tools, "wikipedia_search", { query: "x", language: "evil.com/" })).rejects.toThrow(TypeError);
    await expect(run(tools, "wikipedia_search", { query: "x", language: "EN" })).rejects.toThrow(TypeError);
    expect(requests).toHaveLength(0);
  });

  it("turns an Action API error sent with HTTP 200 into a typed error carrying only the vendor code", async () => {
    const body = JSON.stringify({ error: { code: "badvalue", info: "SECRET-PAYLOAD about USERDATA", "*": "docs" } });
    const { tools } = toolkit(() => ({ body }));
    const error = await failure(run(tools, "wikipedia_search", { query: "USERDATA" }));
    expect(error).toBeInstanceOf(WikipediaArxivError);
    expect(error).toMatchObject({ name: "WikipediaArxivError", status: 200, code: "badvalue" });
  });
});

describe("wikipedia_summary", () => {
  it("reads the REST summary of a title (spaces become underscores, slashes are encoded) and projects it", async () => {
    const { tools, requests } = toolkit(() => ({ body: SUMMARY_BODY }));
    const result = await run(tools, "wikipedia_summary", { title: "Alan Turing" });
    await run(tools, "wikipedia_summary", { title: "AC/DC", language: "fr" });

    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url.href).toBe("https://en.wikipedia.org/api/rest_v1/page/summary/Alan_Turing?redirect=true");
    expect(requests[1]!.url.href).toBe("https://fr.wikipedia.org/api/rest_v1/page/summary/AC%2FDC?redirect=true");
    expect(requests[0]!.headers["api-user-agent"]).toBe(WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent);
    expect(result).toEqual({
      language: "en",
      title: "Alan Turing",
      pageId: 1208,
      type: "standard",
      description: "English computer scientist (1912-1954)",
      extract: "Alan Mathison Turing was an English mathematician and computer scientist.",
      url: "https://en.wikipedia.org/wiki/Alan_Turing",
      timestamp: "2026-11-01T10:00:00Z"
    });
  });

  it("maps a REST 404 to a typed not_found error with no title or body in it", async () => {
    const body = JSON.stringify({
      type: "https://mediawiki.org/wiki/HyperSwitch/errors/not_found",
      title: "Not found.",
      method: "get",
      detail: "Page or revision not found: SECRET-PAYLOAD",
      uri: "/en.wikipedia.org/v1/page/summary/USERDATA"
    });
    const { tools } = toolkit(() => ({ status: 404, body }));
    const error = await failure(run(tools, "wikipedia_summary", { title: "USERDATA" }));
    expect(error).toBeInstanceOf(WikipediaArxivError);
    expect(error).toMatchObject({ status: 404, code: "not_found" });
    expectPayloadFree(error);
  });

  it("reads the newer REST errorKey shape too", async () => {
    const { tools } = toolkit(() => ({ status: 404, body: JSON.stringify({ errorKey: "rest-nonexistent-title", httpCode: 404, messageTranslations: { en: "SECRET-PAYLOAD" } }) }));
    expect(await failure(run(tools, "wikipedia_summary", { title: "x" }))).toMatchObject({ status: 404, code: "rest-nonexistent-title" });
  });
});

describe("wikipedia_extract", () => {
  it("asks the Action API for a plain-text extract and caps it at the default", async () => {
    const long = "Turing. ".repeat(2_000); // 16,000 characters
    const { tools, requests } = toolkit(() => ({ body: extractBody(long) }));
    const result = await run(tools, "wikipedia_extract", { title: "Alan Turing" });

    const params = Object.fromEntries(requests[0]!.url.searchParams);
    expect(requests[0]!.url.origin + requests[0]!.url.pathname).toBe("https://en.wikipedia.org/w/api.php");
    expect(params).toEqual({
      action: "query",
      prop: "extracts|info",
      inprop: "url",
      explaintext: "1",
      exsectionformat: "plain",
      redirects: "1",
      titles: "Alan Turing",
      format: "json",
      formatversion: "2",
      origin: "*"
    });
    expect(result).toMatchObject({
      language: "en",
      title: "Alan Turing",
      pageId: 1208,
      url: "https://en.wikipedia.org/wiki/Alan_Turing",
      totalChars: 16_000,
      truncated: true
    });
    expect((result.text as string).length).toBe(8_000);
    expect(result.chars).toBe(8_000);
  });

  it("honours maxChars up to the toolkit cap, introOnly, and an untruncated short page", async () => {
    const long = "a".repeat(30_000);
    const { tools, requests } = toolkit((url) => ({ body: extractBody(url.searchParams.has("exintro") ? "Short intro." : long) }));
    const capped = await run(tools, "wikipedia_extract", { title: "X", maxChars: 1_000_000 });
    expect((capped.text as string).length).toBe(20_000);
    const small = await run(tools, "wikipedia_extract", { title: "X", maxChars: 10 });
    expect(small.text).toBe("aaaaaaaaaa");
    const intro = await run(tools, "wikipedia_extract", { title: "X", introOnly: true });
    expect(requests[2]!.url.searchParams.get("exintro")).toBe("1");
    expect(intro).toMatchObject({ text: "Short intro.", truncated: false, totalChars: 12, chars: 12 });

    const raised = toolkit(() => ({ body: extractBody(long) }), { extractMaxChars: 25_000 });
    expect(((await run(raised.tools, "wikipedia_extract", { title: "X", maxChars: 99_999 })).text as string).length).toBe(25_000);
  });

  it("maps a missing page to a typed 404 missingtitle error", async () => {
    const body = JSON.stringify({ query: { pages: [{ ns: 0, title: "USERDATA", missing: true }] } });
    const { tools } = toolkit(() => ({ body }));
    const error = await failure(run(tools, "wikipedia_extract", { title: "USERDATA" }));
    expect(error).toMatchObject({ status: 404, code: "missingtitle" });
    expectPayloadFree(error);
  });

  it("maps an invalid title to a typed 400 invalidtitle error", async () => {
    const body = JSON.stringify({ query: { pages: [{ title: "x", invalidreason: "SECRET-PAYLOAD", invalid: true }] } });
    const { tools } = toolkit(() => ({ body }));
    expect(await failure(run(tools, "wikipedia_extract", { title: "x" }))).toMatchObject({ status: 400, code: "invalidtitle" });
  });
});

// ---------------------------------------------------------------------------
// arXiv
// ---------------------------------------------------------------------------

describe("arxiv_search", () => {
  it("builds the export API query from terms and a category, and projects each entry", async () => {
    const { tools, requests } = toolkit(() => ({ body: atomFeed(PAPER_ENTRY, 120, 0, 10), contentType: "application/atom+xml" }));
    const result = await run(tools, "arxiv_search", { query: "graph neural", category: "cs.LG", sortBy: "submittedDate", sortOrder: "ascending" });

    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin + request.url.pathname).toBe("https://export.arxiv.org/api/query");
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      search_query: "(all:graph AND all:neural) AND cat:cs.LG",
      start: "0",
      max_results: "10",
      sortBy: "submittedDate",
      sortOrder: "ascending"
    });
    expect(request.headers["user-agent"]).toBe(WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent);
    expect(request.headers["api-user-agent"]).toBeUndefined();
    expect(request.headers.accept).toBe("application/atom+xml");

    expect(result).toEqual({
      totalResults: 120,
      start: 0,
      results: [{
        id: "2101.00001v2",
        title: "Graph Neural Networks & Friends",
        authors: ["Ada Lovelace", "Alan Turing", "Grace Hopper"],
        summary: "We study graph neural networks. They work <well>.",
        published: "2021-01-01T00:00:01Z",
        updated: "2021-02-03T04:05:06Z",
        primaryCategory: "cs.LG",
        categories: ["cs.LG", "stat.ML"],
        absUrl: "https://arxiv.org/abs/2101.00001v2",
        pdfUrl: "https://arxiv.org/pdf/2101.00001v2",
        doi: "10.1000/xyz123",
        journalRef: "J. Graphs 1 (2021)",
        comment: "12 pages, 3 figures"
      }],
      nextStart: 1
    });
  });

  it("passes a fielded query through, caps max_results and start, and defaults the sort", async () => {
    const { tools, requests } = toolkit(() => ({ body: atomFeed("", 0) }));
    const result = await run(tools, "arxiv_search", { query: "au:hinton AND ti:boltzmann", maxResults: 900, start: 99_999 });
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({
      search_query: "au:hinton AND ti:boltzmann",
      start: "10000",
      max_results: "50",
      sortBy: "relevance",
      sortOrder: "descending"
    });
    expect(result).toEqual({ totalResults: 0, start: 10_000, results: [] });

    await run(tools, "arxiv_search", { category: "hep-th" });
    expect(requests[1]!.url.searchParams.get("search_query")).toBe("cat:hep-th");
  });

  it("refuses a call with neither query nor category, a bad category or sort, before any request", async () => {
    const { tools, requests } = toolkit(() => ({ body: atomFeed("") }));
    await expect(run(tools, "arxiv_search", {})).rejects.toThrow(TypeError);
    await expect(run(tools, "arxiv_search", { category: "cs.LG OR all:x" })).rejects.toThrow(TypeError);
    await expect(run(tools, "arxiv_search", { query: "x", sortBy: "random" })).rejects.toThrow(TypeError);
    await expect(run(tools, "arxiv_search", { query: "x", sortOrder: "up" })).rejects.toThrow(TypeError);
    expect(requests).toHaveLength(0);
  });

  it("turns an arXiv error entry (HTTP 400 or 200) into a typed error whose code drops the echoed input", async () => {
    for (const status of [400, 200]) {
      const { tools } = toolkit(() => ({ status, body: ERROR_FEED, contentType: "application/atom+xml" }));
      const error = await failure(run(tools, "arxiv_search", { query: "USERDATA" }));
      expect(error).toBeInstanceOf(WikipediaArxivError);
      expect(error).toMatchObject({ status: 400, code: "incorrect_id_format" });
      expectPayloadFree(error);
    }
  });
});

describe("arxiv_get_paper", () => {
  it("normalises every id spelling to one id_list request", async () => {
    const { tools, requests } = toolkit(() => ({ body: atomFeed(PAPER_ENTRY) }), { arxivMinIntervalMs: 0 });
    for (const id of ["2101.00001v2", "arXiv:2101.00001v2", "https://arxiv.org/abs/2101.00001v2", "http://arxiv.org/pdf/2101.00001v2.pdf"]) {
      const paper = await run(tools, "arxiv_get_paper", { id });
      expect(paper.id).toBe("2101.00001v2");
      expect(paper.pdfUrl).toBe("https://arxiv.org/pdf/2101.00001v2");
    }
    await run(tools, "arxiv_get_paper", { id: "hep-th/9901001" });
    expect(requests.map((r) => r.url.searchParams.get("id_list"))).toEqual([
      "2101.00001v2", "2101.00001v2", "2101.00001v2", "2101.00001v2", "hep-th/9901001"
    ]);
    expect(requests[0]!.url.searchParams.get("max_results")).toBe("1");
    expect(requests[0]!.url.searchParams.has("search_query")).toBe(false);
  });

  it("refuses an id that is not an arXiv id before any request", async () => {
    const { tools, requests } = toolkit(() => ({ body: atomFeed(PAPER_ENTRY) }));
    for (const id of ["", "2101", "../../etc", "2101.00001 OR x", "https://evil.example/abs/2101.00001"]) {
      await expect(run(tools, "arxiv_get_paper", { id })).rejects.toThrow(TypeError);
    }
    expect(requests).toHaveLength(0);
  });

  it("maps an empty feed, or an entry with no title, to a typed 404 not_found", async () => {
    const empty = toolkit(() => ({ body: atomFeed("", 0) }));
    expect(await failure(run(empty.tools, "arxiv_get_paper", { id: "2101.99999" }))).toMatchObject({ status: 404, code: "not_found" });
    const hollow = toolkit(() => ({ body: atomFeed("<entry><id>http://arxiv.org/abs/2101.99999</id></entry>") }));
    expect(await failure(run(hollow.tools, "arxiv_get_paper", { id: "2101.99999" }))).toMatchObject({ status: 404, code: "not_found" });
  });

  it("maps the error entry for a malformed id to a typed error", async () => {
    const { tools } = toolkit(() => ({ status: 400, body: ERROR_FEED }));
    const error = await failure(run(tools, "arxiv_get_paper", { id: "2101.00001" }));
    expect(error).toMatchObject({ status: 400, code: "incorrect_id_format" });
  });
});

// ---------------------------------------------------------------------------
// Atom parsing
// ---------------------------------------------------------------------------

describe("parseArxivAtomFeed", () => {
  it("reads the opensearch totals and a full entry", () => {
    const feed = parseArxivAtomFeed(atomFeed(PAPER_ENTRY, 7, 3, 2));
    expect(feed.totalResults).toBe(7);
    expect(feed.startIndex).toBe(3);
    expect(feed.itemsPerPage).toBe(2);
    expect(feed.error).toBeUndefined();
    expect(feed.entries).toHaveLength(1);
    expect(feed.entries[0]).toMatchObject({ id: "2101.00001v2", authors: ["Ada Lovelace", "Alan Turing", "Grace Hopper"], categories: ["cs.LG", "stat.ML"] });
  });

  it("tolerates CDATA, numeric and named entities, prefixes, comments, single quotes and missing fields", () => {
    const xml = `<?xml version='1.0'?>
<atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
  <!-- <entry><title>commented out</title></entry> -->
  <atom:entry>
    <atom:id>http://arxiv.org/abs/hep-th/9901001v1</atom:id>
    <atom:title><![CDATA[Strings & <Branes>]]> in caf&#233; &#x00E9;t&eacute;</atom:title>
    <atom:summary><![CDATA[a &amp; b]]></atom:summary>
    <atom:author><atom:name>Ren&#xE9; Descartes</atom:name></atom:author>
    <atom:author><atom:name></atom:name></atom:author>
    <atom:author/>
    <atom:link href='http://arxiv.org/abs/hep-th/9901001v1' rel='alternate' type='text/html'/>
  </atom:entry>
  <entry>
    <title>Bare</title>
  </entry>
</atom:feed>`;
    const feed = parseArxivAtomFeed(xml);
    expect(feed.totalResults).toBeUndefined();
    expect(feed.entries).toHaveLength(2);
    const [first, bare] = feed.entries;
    expect(first).toEqual({
      id: "hep-th/9901001v1",
      title: "Strings & <Branes> in café ét&eacute;",
      authors: ["René Descartes"],
      summary: "a &amp; b",
      categories: [],
      absUrl: "https://arxiv.org/abs/hep-th/9901001v1"
    });
    expect(bare).toEqual({ id: "", title: "Bare", authors: [], summary: "", categories: [] });
  });

  it("flags the arXiv error entry and keeps only its code", () => {
    const feed = parseArxivAtomFeed(ERROR_FEED);
    expect(feed.error).toEqual({ code: "incorrect_id_format" });
    expect(feed.entries).toEqual([]);
    expect(JSON.stringify(feed)).not.toContain("USERDATA");
  });

  it("returns an empty feed for text that is not Atom", () => {
    expect(parseArxivAtomFeed("not xml at all <<<")).toEqual({ entries: [] });
    expect(parseArxivAtomFeed("")).toEqual({ entries: [] });
  });

  it("parses hostile markup in linear time (no regex backtracking)", async () => {
    const n = 200_000;
    let started = performance.now();
    parseArxivAtomFeed(`<feed><entry>${"<id ".repeat(n)}</entry></feed>`);
    parseArxivAtomFeed(`<feed><entry><title>${"<".repeat(n)}</title></entry></feed>`);
    parseArxivAtomFeed(`<feed><entry><link ${"a ".repeat(n)}/><link href=${"\"a='".repeat(n)}/></entry></feed>`);
    expect(performance.now() - started).toBeLessThan(1_000);

    const { tools } = toolkit(() => ({ body: JSON.stringify({ query: { search: [{ title: "T", snippet: "<".repeat(n) }] } }) }));
    started = performance.now();
    const result = await run(tools, "wikipedia_search", { query: "x" });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect((result.results as JsonObject[])[0]!.title).toBe("T");
  });

  it("keeps the tolerant tag and attribute rules of the linear scanner", () => {
    const xml = `<atom:feed><atom:entry><atom:id>http://arxiv.org/abs/2101.00009v1</atom:id><idx>no</idx>
      <atom:title>A <b>bold</b> &amp; <i>odd</i> title</atom:title>
      <atom:link rel = 'alternate' href = "http://arxiv.org/abs/2101.00009v1"/>
      <atom:link broken title="pdf" href='https://arxiv.org/pdf/2101.00009v1' rel="related"/>
      <atom:category term="cs.AI" /><atom:category term="cs.AI"/><atom:category term='cs.LG'/>
      </atom:entry></atom:feed>`;
    const entry = parseArxivAtomFeed(xml).entries[0]!;
    expect(entry.id).toBe("2101.00009v1");
    expect(entry.title).toBe("A bold & odd title");
    expect(entry.absUrl).toBe("https://arxiv.org/abs/2101.00009v1");
    expect(entry.pdfUrl).toBe("https://arxiv.org/pdf/2101.00009v1");
    expect(entry.categories).toEqual(["cs.AI", "cs.LG"]);
  });

  it("caps the abstract and the author list, and counts every author", async () => {
    const authors = Array.from({ length: 80 }, (_, i) => `<author><name>Author ${i}</name></author>`).join("");
    const entry = `<entry><id>http://arxiv.org/abs/2101.00002v1</id><title>Big</title><summary>${"word ".repeat(2_000)}</summary>${authors}</entry>`;
    const { tools } = toolkit(() => ({ body: atomFeed(entry) }));
    const paper = await run(tools, "arxiv_get_paper", { id: "2101.00002" });
    expect((paper.authors as string[]).length).toBe(50);
    expect(paper.authorCount).toBe(80);
    expect((paper.summary as string).length).toBe(5_000);
    expect(paper.summaryTruncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Spacing, caps, timeout and abort
// ---------------------------------------------------------------------------

describe("arXiv request spacing", () => {
  it("waits out the minimum interval between arXiv calls, never before the first, and not for Wikipedia", async () => {
    const { tools, clock } = toolkit((url) => ({ body: url.host.includes("arxiv") ? atomFeed(PAPER_ENTRY) : SEARCH_BODY }));
    await run(tools, "arxiv_search", { query: "a" });
    expect(clock.sleeps).toEqual([]);
    clock.advance(1_000);
    await run(tools, "arxiv_get_paper", { id: "2101.00001" }); // shares the search's spacing
    expect(clock.sleeps).toEqual([2_000]);
    await run(tools, "wikipedia_search", { query: "a" });
    await run(tools, "wikipedia_search", { query: "b" });
    expect(clock.sleeps).toEqual([2_000]);
    clock.advance(5_000);
    await run(tools, "arxiv_search", { query: "c" });
    expect(clock.sleeps).toEqual([2_000]);
  });

  it("spaces concurrent calls one after another", async () => {
    const { tools, clock, requests } = toolkit(() => ({ body: atomFeed(PAPER_ENTRY) }), { arxivMinIntervalMs: 500 });
    await Promise.all([1, 2, 3].map((n) => run(tools, "arxiv_search", { query: `q${n}` })));
    expect(clock.sleeps).toEqual([500, 500]);
    expect(requests).toHaveLength(3);
  });

  it("spaces only the starts: a slow response can overlap the next request", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const clock = manualClock();
    const fake = fakeFetch(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return { body: atomFeed(PAPER_ENTRY) };
    });
    const tools = createArxivTools({ fetch: fake.fetch, now: clock.now, sleep: clock.sleep, arxivMinIntervalMs: 500 });
    await Promise.all([1, 2].map((n) => run(tools, "arxiv_search", { query: `q${n}` })));
    expect(clock.sleeps).toEqual([500]);
    expect(maxInFlight).toBe(2);
  });

  it("takes 0 to turn spacing off, and uses real timers by default without waiting before the first call", async () => {
    const off = toolkit(() => ({ body: atomFeed(PAPER_ENTRY) }), { arxivMinIntervalMs: 0 });
    await run(off.tools, "arxiv_search", { query: "a" });
    await run(off.tools, "arxiv_search", { query: "b" });
    expect(off.clock.sleeps).toEqual([]);

    const fake = fakeFetch(() => ({ body: atomFeed(PAPER_ENTRY) }));
    const tools = createArxivTools({ fetch: fake.fetch, arxivMinIntervalMs: 30 });
    const started = Date.now();
    await run(tools, "arxiv_search", { query: "a" });
    await run(tools, "arxiv_search", { query: "b" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});

describe("transport bounds", () => {
  it("calls an injected fetch, now and sleep without a receiver, as a platform fetch requires", async () => {
    const fake = fakeFetch(() => ({ body: atomFeed(PAPER_ENTRY) }));
    const clock = manualClock();
    const receivers: unknown[] = [];
    function strictFetch(this: unknown, input: string, init?: RequestInit): Promise<Response> {
      receivers.push(this);
      return fake.fetch(input, init);
    }
    function strictNow(this: unknown): number {
      receivers.push(this);
      return clock.now();
    }
    function strictSleep(this: unknown, ms: number): Promise<void> {
      receivers.push(this);
      return clock.sleep(ms);
    }
    const tools = createArxivTools({ fetch: strictFetch, now: strictNow, sleep: strictSleep });
    await run(tools, "arxiv_search", { query: "a" });
    await run(tools, "arxiv_search", { query: "b" });
    expect(clock.sleeps).toHaveLength(1);
    expect(receivers.length).toBeGreaterThanOrEqual(4);
    expect(receivers.every((receiver) => receiver === undefined)).toBe(true);
  });

  it("times out a request that never answers with a typed timeout error", async () => {
    const hang = hangingFetch();
    const tools = createWikipediaArxivTools({ fetch: hang.fetch, timeoutMs: 20 });
    const error = await failure(run(tools, "wikipedia_summary", { title: "USERDATA" }));
    expect(error).toBeInstanceOf(WikipediaArxivError);
    expect(error).toMatchObject({ status: 0, code: "timeout" });
    expect(hang.requests[0]!.signal?.aborted).toBe(true);
    expectPayloadFree(error);
  });

  it("honours the run's abort signal, before and during a request and during the arXiv wait", async () => {
    const hang = hangingFetch();
    const tools = createWikipediaArxivTools({ fetch: hang.fetch, timeoutMs: 60_000 });
    const controller = new AbortController();
    const pending = failure(run(tools, "wikipedia_search", { query: "x" }, contextWith(controller.signal)));
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new Error("SECRET-PAYLOAD reason"));
    const error = await pending;
    expect(error).toMatchObject({ status: 0, code: "aborted" });
    expectPayloadFree(error);

    const before = await failure(run(tools, "wikipedia_search", { query: "x" }, contextWith(AbortSignal.abort())));
    expect(before).toMatchObject({ code: "aborted" });
    expect(hang.requests).toHaveLength(1);

    const fake = fakeFetch(() => ({ body: atomFeed(PAPER_ENTRY) }));
    const arxiv = createArxivTools({ fetch: fake.fetch, arxivMinIntervalMs: 60_000 });
    await run(arxiv, "arxiv_search", { query: "a" });
    const waiting = new AbortController();
    const waited = failure(run(arxiv, "arxiv_search", { query: "b" }, contextWith(waiting.signal)));
    await new Promise((resolve) => setTimeout(resolve, 5));
    waiting.abort();
    expect(await waited).toMatchObject({ code: "aborted" });
    expect(fake.requests).toHaveLength(1);
  });

  it("refuses a response over the byte cap", async () => {
    const big = JSON.stringify({ query: { pages: [{ title: "x", extract: "a".repeat(WIKIPEDIA_ARXIV_LIMITS.responseMaxBytes) }] } });
    const { tools } = toolkit(() => ({ body: big }));
    expect(await failure(run(tools, "wikipedia_extract", { title: "x" }))).toMatchObject({ status: 200, code: "response_too_large" });
  });

  it("maps a transport failure and a body that is not JSON to typed errors without the URL", async () => {
    const tools = createWikipediaArxivTools({
      fetch: () => Promise.reject(new TypeError("fetch failed: https://en.wikipedia.org/w/api.php?srsearch=USERDATA"))
    });
    const error = await failure(run(tools, "wikipedia_search", { query: "USERDATA" }));
    expect(error).toMatchObject({ status: 0, code: "network_error" });
    expectPayloadFree(error);

    const html = toolkit(() => ({ body: "<html>SECRET-PAYLOAD</html>", contentType: "text/html" }));
    const invalid = await failure(run(html.tools, "wikipedia_search", { query: "x" }));
    expect(invalid).toMatchObject({ status: 200, code: "invalid_response" });
    expectPayloadFree(invalid);
  });

  it("gives a status-only code for an HTTP error with no vendor code", async () => {
    const { tools } = toolkit(() => ({ status: 503, body: "SECRET-PAYLOAD", contentType: "text/plain" }));
    expect(await failure(run(tools, "arxiv_search", { query: "x" }))).toMatchObject({ status: 503, code: "http_error" });
    const limited = toolkit(() => ({ status: 429, body: "slow down" }));
    expect(await failure(run(limited.tools, "wikipedia_search", { query: "x" }))).toMatchObject({ status: 429, code: "rate_limited" });
  });
});

function expectPayloadFree(error: unknown): void {
  expect(error).toBeInstanceOf(WikipediaArxivError);
  const typed = error as WikipediaArxivError;
  const shown = [typed.message, String(typed), JSON.stringify(typed), JSON.stringify(Object.getOwnPropertyNames(typed))].join("\n");
  expect(shown).not.toContain("SECRET-PAYLOAD");
  expect(shown).not.toContain("USERDATA");
  expect(shown).not.toContain("wikipedia.org/");
  expect(shown).not.toContain("arxiv.org/");
  expect(typed.cause).toBeUndefined();
  expect(Object.keys(typed).sort()).toEqual(["code", "status"]);
}

// ---------------------------------------------------------------------------
// Own-property reads
// ---------------------------------------------------------------------------

describe("own-property reads", () => {
  it("ignores options and tool inputs a caller object only inherits", async () => {
    const fake = fakeFetch(() => ({ body: SEARCH_BODY }));
    const inherited = Object.create({ userAgent: "inherited-agent", language: "xx", timeoutMs: -5 }) as WikipediaArxivToolsOptions;
    Object.defineProperty(inherited, "fetch", { value: fake.fetch, enumerable: true });
    const tools = createWikipediaArxivTools(inherited);
    await run(tools, "wikipedia_search", { query: "x" });
    expect(fake.requests[0]!.headers["user-agent"]).toBe(WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent);
    expect(fake.requests[0]!.url.host).toBe("en.wikipedia.org");

    const input = Object.create({ query: "inherited", limit: 1, language: "de" }) as JsonObject;
    await expect(run(tools, "wikipedia_search", input)).rejects.toThrow(TypeError);
    const extractInput = Object.create({ introOnly: true }) as JsonObject;
    Object.defineProperty(extractInput, "title", { value: "Alan Turing", enumerable: true });
    await run(tools, "wikipedia_extract", extractInput).catch(() => undefined);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1]!.url.searchParams.has("exintro")).toBe(false);

    class Options {
      fetch = fake.fetch;
      get userAgent(): string {
        return "class-getter-agent";
      }
    }
    await run(createWikipediaArxivTools(new Options() as WikipediaArxivToolsOptions), "wikipedia_search", { query: "y" });
    expect(fake.requests[2]!.headers["user-agent"]).toBe(WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent);
  });

  it("ignores options and tool inputs that only a polluted Object.prototype holds", async () => {
    const fake = fakeFetch(() => ({ body: SEARCH_BODY }));
    const proto = Object.prototype as Record<string, unknown>;
    proto.userAgent = "polluted-agent";
    proto.language = "xx";
    proto.timeoutMs = -5;
    proto.query = "polluted";
    try {
      const tools = createWikipediaArxivTools({ fetch: fake.fetch });
      await run(tools, "wikipedia_search", { query: "x" });
      expect(fake.requests[0]!.headers["user-agent"]).toBe(WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent);
      expect(fake.requests[0]!.url.host).toBe("en.wikipedia.org");
      await expect(run(tools, "wikipedia_search", {})).rejects.toThrow(TypeError);
      expect(fake.requests).toHaveLength(1);
    } finally {
      delete proto.userAgent;
      delete proto.language;
      delete proto.timeoutMs;
      delete proto.query;
    }
  });

  it("does not read vendor fields a polluted Object.prototype would supply", async () => {
    const body = JSON.stringify({ query: { search: [{ title: "Only title" }] } });
    const { tools } = toolkit(() => ({ body }));
    const proto = Object.prototype as Record<string, unknown>;
    proto.pageid = 666;
    proto.totalhits = 666;
    proto.snippet = "polluted";
    try {
      const result = await run(tools, "wikipedia_search", { query: "x" });
      expect(result).toEqual({
        language: "en",
        query: "x",
        totalHits: 1,
        results: [{ title: "Only title", url: "https://en.wikipedia.org/wiki/Only_title", snippet: "" }]
      });
    } finally {
      delete proto.pageid;
      delete proto.totalhits;
      delete proto.snippet;
    }
  });
});

// ---------------------------------------------------------------------------
// Through the real runtime
// ---------------------------------------------------------------------------

describe("through the runtime", () => {
  it("runs a connector tool with no approval handler and hands its result to the model", async () => {
    const fake = fakeFetch((url) => ({ body: url.host.includes("arxiv") ? atomFeed(PAPER_ENTRY) : SUMMARY_BODY }));
    const model = scriptedModel({
      turns: [
        { toolCalls: [{ id: "c1", name: "wikipedia_summary", arguments: { title: "Alan Turing" } }] },
        { toolCalls: [{ id: "c2", name: "arxiv_get_paper", arguments: { id: "2101.00001" } }] },
        "Turing was an English mathematician."
      ]
    });
    const trace = new InMemoryTraceSink();
    const result = await runAgent(
      { name: "researcher", instructions: "Look it up.", model: model.id, tools: createWikipediaArxivTools({ fetch: fake.fetch, arxivMinIntervalMs: 0 }) },
      "Who was Alan Turing?",
      { providers: [model], trace }
    );

    expect(result.content).toBe("Turing was an English mathematician.");
    expect(result.toolResults.map((r) => [r.name, r.ok])).toEqual([["wikipedia_summary", true], ["arxiv_get_paper", true]]);
    expect(fake.requests.map((r) => r.url.host)).toEqual(["en.wikipedia.org", "export.arxiv.org"]);
    const toolText = JSON.stringify(model.requests[2]!.messages.filter((m) => m.role === "tool"));
    expect(toolText).toContain("Alan Mathison Turing was an English mathematician");
    expect(toolText).toContain("Graph Neural Networks & Friends");
    expect(model.requests[0]!.tools?.map((t) => t.name)).toEqual([
      "wikipedia_search", "wikipedia_summary", "wikipedia_extract", "arxiv_search", "arxiv_get_paper"
    ]);
    const events = await trace.list(result.traceId);
    expect(events.some((event) => event.kind.startsWith("tool.approval"))).toBe(false);
  });

  it("is refused under the same setup when a tool is high risk, so the run above passed no gate by accident", async () => {
    const [summary] = createWikipediaTools({ fetch: fakeFetch(() => ({ body: SUMMARY_BODY })).fetch }).slice(1);
    const risky: ToolDefinition = { ...summary!, annotations: { ...summary!.annotations, risk: "high" } };
    const model = scriptedModel({ turns: [{ toolCalls: [{ id: "c1", name: "wikipedia_summary", arguments: { title: "Alan Turing" } }] }, "ok"] });
    const result = await runAgent({ name: "researcher", instructions: "x", model: model.id, tools: [risky] }, "go", { providers: [model] });
    expect(result.toolResults[0]!.ok).toBe(false);
  });
});
