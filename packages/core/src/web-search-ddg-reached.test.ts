import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";
import {
  KEYLESS_SEARCH_DID_NOT_RUN,
  KEYLESS_SEARCH_DID_NOT_RUN_FIRST_SENTENCE,
  createDefaultWebSearchTool,
  createDuckDuckGoSearchPort,
  type SearchFetch
} from "./web-search-providers.js";

/**
 * Keyless web search counts DuckDuckGo's HTML results page as answered only when it came back with HTTP 200
 * and DuckDuckGo's own markers: a `result__a` result link, or the `no-results` block it shows when nothing
 * matched. A 202 (its challenge), another 2xx, or a 200 page with neither marker did not answer. With no
 * Instant Answer content the search then fails, naming both statuses, instead of reporting that it found
 * nothing, and the agent's turn says so in plain words. No network: every reply below is scripted.
 */

const CTX = {} as ToolExecutionContext;

/** The exact words the product shows. */
const FIRST_SENTENCE = "Web search did not run: the free search service did not answer this machine.";
const WORDS =
  "Web search did not run: the free search service did not answer this machine. To search from here, set a search provider key (for example TAVILY_API_KEY or OMEGA_BRAVE_API_KEY), or choose a provider with OMEGA_SEARCH_PROVIDER.";

const IA_EMPTY = { AbstractText: "", AbstractURL: "", Heading: "", Results: [], RelatedTopics: [] };
const IA_ABSTRACT = { AbstractText: "Node.js is a runtime.", AbstractURL: "https://nodejs.org/", Heading: "Node.js", Results: [], RelatedTopics: [] };

/** The page html.duckduckgo.com serves when nothing matched: its `no-results` block, no result links. */
const NO_RESULTS_PAGE = `<html><body><div id="links" class="results">
<div class="result results_links results_links_deep result--no-result"><div class="no-results">No  results.</div></div>
</div></body></html>`;
/** A results page: one `result__a` link (through DuckDuckGo's redirect) and its snippet. */
const RESULTS_PAGE = `<html><body><div class="result results_links results_links_deep web-result"><div class="links_main links_deep result__body">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent("https://example.org/omega")}&amp;rut=1">Omega <b>agent</b></a></h2>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">An agent <b>runtime</b>.</a>
</div></div></body></html>`;
/** What a blocked machine gets instead: a page that asks the browser to prove it is human. */
const CHALLENGE_PAGE = `<html><head><title>DuckDuckGo</title></head><body><div class="anomaly-modal__mask"><div class="anomaly-modal__modal">Unfortunately, bots use DuckDuckGo too.</div></div></body></html>`;
/** A page whose layout changed: links the parser cannot read, and no no-results block. */
const CHANGED_LAYOUT_PAGE = `<html><body><article data-testid="result"><a href="https://example.org/omega">Omega agent</a></article></body></html>`;

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

/** A fetch that answers the Instant Answer API and the HTML page from a script, and refuses any other host. */
function scripted(ia: Reply, html: Reply): SearchFetch & { readonly hosts: string[] } {
  const hosts: string[] = [];
  const fetchImpl = async (url: string) => {
    const host = new URL(url).host;
    hosts.push(host);
    if (host !== "api.duckduckgo.com" && host !== "html.duckduckgo.com") {
      throw new Error(`unexpected host ${host}`);
    }
    const reply = host === "html.duckduckgo.com" ? html : ia;
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
      text: async () => (typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body))
    };
  };
  return Object.assign(fetchImpl, { hosts });
}

async function searchFailure(fetchImpl: SearchFetch): Promise<string> {
  const failure = await createDuckDuckGoSearchPort({ fetchImpl }).search("omega agent runtime").then(
    (results) => new Error(`expected a failure, got ${results.length} results`),
    (error: unknown) => error
  );
  expect(failure).toBeInstanceOf(Error);
  const message = (failure as Error).message;
  expect(message).not.toMatch(/^expected a failure/);
  return message;
}

describe("keyless web search counts DuckDuckGo's HTML page as answered only when it really answered", () => {
  it("(i) a 202 from the HTML page with an empty Instant Answer fails, naming both statuses", async () => {
    const fetchImpl = scripted({ status: 200, body: IA_EMPTY }, { status: 202, body: CHALLENGE_PAGE });
    const message = await searchFailure(fetchImpl);
    expect(message).toContain("Instant Answer HTTP 200");
    expect(message).toContain("HTML HTTP 202");
    expect(message).toContain(WORDS);
    expect(fetchImpl.hosts).toEqual(["api.duckduckgo.com", "html.duckduckgo.com"]);
  });

  it("(i) any other 2xx from the HTML page is not an answer either, even with result links in it", async () => {
    for (const status of [201, 203, 204, 206]) {
      const message = await searchFailure(scripted({ status: 200, body: IA_EMPTY }, { status, body: RESULTS_PAGE }));
      expect(message).toContain(`HTML HTTP ${status}`);
    }
  });

  it("(ii) a 200 no-results page with an empty Instant Answer is an honest empty list", async () => {
    const fetchImpl = scripted({ status: 200, body: IA_EMPTY }, { status: 200, body: NO_RESULTS_PAGE });
    await expect(createDuckDuckGoSearchPort({ fetchImpl }).search("omega agent runtime")).resolves.toEqual([]);
    expect(fetchImpl.hosts).toEqual(["api.duckduckgo.com", "html.duckduckgo.com"]);
  });

  it("(ii) a 200 no-results page is an honest empty list when the Instant Answer API failed too", async () => {
    const fetchImpl = scripted({ status: 503, body: {} }, { status: 200, body: NO_RESULTS_PAGE });
    await expect(createDuckDuckGoSearchPort({ fetchImpl }).search("omega agent runtime")).resolves.toEqual([]);
  });

  it("(iii) a 200 results page gives its results", async () => {
    const fetchImpl = scripted({ status: 200, body: IA_EMPTY }, { status: 200, body: RESULTS_PAGE });
    await expect(createDuckDuckGoSearchPort({ fetchImpl }).search("omega agent runtime")).resolves.toEqual([
      { title: "Omega agent", url: "https://example.org/omega", snippet: "An agent runtime." }
    ]);
  });

  it("(iv) an Instant Answer abstract is still the result when the HTML page answers 202", async () => {
    const fetchImpl = scripted({ status: 200, body: IA_ABSTRACT }, { status: 202, body: CHALLENGE_PAGE });
    await expect(createDuckDuckGoSearchPort({ fetchImpl }).search("node")).resolves.toEqual([
      { title: "Node.js", url: "https://nodejs.org/", snippet: "Node.js is a runtime." }
    ]);
  });

  it("(v) a 200 page with neither marker did not answer, so an empty Instant Answer fails", async () => {
    for (const page of [CHALLENGE_PAGE, CHANGED_LAYOUT_PAGE, ""]) {
      const message = await searchFailure(scripted({ status: 200, body: IA_EMPTY }, { status: 200, body: page }));
      expect(message).toContain("Instant Answer HTTP 200");
      expect(message).toContain("HTML HTTP 200 without a results page");
      expect(message).toContain(WORDS);
    }
  });

  it("a total outage still fails, naming both statuses", async () => {
    const message = await searchFailure(scripted({ status: 503, body: {} }, { status: 503, body: "" }));
    expect(message).toContain("Instant Answer HTTP 503");
    expect(message).toContain("HTML HTTP 503");
  });
});

describe("the words", () => {
  it("are exact: a first sentence every surface keeps, then how to set a search provider", () => {
    expect(KEYLESS_SEARCH_DID_NOT_RUN_FIRST_SENTENCE).toBe(FIRST_SENTENCE);
    expect(KEYLESS_SEARCH_DID_NOT_RUN).toBe(WORDS);
    expect(KEYLESS_SEARCH_DID_NOT_RUN.startsWith(`${KEYLESS_SEARCH_DID_NOT_RUN_FIRST_SENTENCE} `)).toBe(true);
    expect(KEYLESS_SEARCH_DID_NOT_RUN).not.toMatch(/DuckDuckGo|refused|HTTP/);
  });
});

describe("(vi) the sentence reaches the agent's turn", () => {
  const challenged = (): SearchFetch => scripted({ status: 200, body: IA_EMPTY }, { status: 202, body: CHALLENGE_PAGE });

  it("the web_search tool returns a failed result with words for the model, not a successful empty search", async () => {
    const tool = createDefaultWebSearchTool({ env: {}, fetchImpl: challenged() });
    const result = (await tool.execute({ query: "omega agent runtime" }, CTX)) as JsonObject;
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("results");
    expect(result).not.toHaveProperty("resultCount");
    expect(String(result.error)).toContain(FIRST_SENTENCE);
    expect(String(result.error)).not.toMatch(/HTTP|API_KEY/);
    expect(result.detail).toBe("DuckDuckGo search failed (Instant Answer HTTP 200, HTML HTTP 202)");
  });

  it("a runtime turn sends the model the failed web_search result with the words in it", async () => {
    class SearchingModel implements ModelProvider {
      readonly id = "keyless-search-model";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? { content: "Searching.", toolCalls: [{ id: "search-1", name: "web_search", arguments: { query: "omega agent runtime" } }] }
          : { content: "Web search did not run." };
      }
    }
    const model = new SearchingModel();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(createDefaultWebSearchTool({ env: {}, fetchImpl: challenged() }))
    });
    const output = await runtime.run({
      id: "keyless-search-agent",
      name: "Keyless search agent",
      instructions: "Search the web, then answer.",
      model: model.id,
      tools: ["web_search"],
      sandbox: { mode: "none" }
    }, {
      input: "Find the omega agent runtime.",
      sessionId: "keyless-search-session"
    });

    const toolMessage = model.requests[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage).toBeDefined();
    const sent = typeof toolMessage?.content === "string" ? toolMessage.content : JSON.stringify(toolMessage?.content);
    expect(sent).toContain(FIRST_SENTENCE);
    expect(sent).toContain("do not guess addresses");
    expect(sent).toContain('"ok":false');
    expect(sent).not.toContain('"results"');
    const content = output.toolResults[0]?.content as JsonObject | undefined;
    expect(content?.ok).toBe(false);
    expect(String(content?.error)).toContain(FIRST_SENTENCE);
  });
});
