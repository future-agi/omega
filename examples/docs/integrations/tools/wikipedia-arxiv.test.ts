// The Wikipedia and arXiv tools in an agent run, with no key and no network: the model's replies are
// recorded in OpenAI's wire format, and Wikipedia and arXiv answer from recorded bodies in their own
// formats (JSON and Atom XML). The test checks what each service was asked and what the model read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { markTestFetch, replyExchange, withReplay, type ReplayExchange } from "@omega/core/testing";
import { main } from "./wikipedia-arxiv.ts";

const ANSWER =
  "Ashish Vaswani and colleagues at Google introduced the transformer in 2017. " +
  "Their paper is Attention Is All You Need (arXiv 1706.03762).";

const RECORDED: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    {
      id: "01",
      toolCalls: [
        { id: "call_01", name: "wikipedia_summary", arguments: { title: "Transformer (deep learning architecture)" } },
        { id: "call_02", name: "arxiv_search", arguments: { query: "attention is all you need", maxResults: 1 } }
      ]
    },
    { tools: ["wikipedia_search", "wikipedia_summary", "wikipedia_extract", "arxiv_search", "arxiv_get_paper"] }
  ),
  replyExchange(MODELS.openai, { id: "02", text: ANSWER }, { toolResultIncludes: ["1706.03762v7", "Ashish Vaswani"] })
];

const SUMMARY = {
  type: "standard",
  title: "Transformer (deep learning architecture)",
  pageid: 61603971,
  description: "Deep learning architecture",
  extract: "A transformer is a deep learning architecture based on multi-head attention, proposed in 2017.",
  content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Transformer_(deep_learning_architecture)" } }
};

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All You Need</title>
    <summary>The dominant sequence transduction models are based on complex recurrent networks.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <link href="http://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
    <arxiv:primary_category term="cs.CL"/>
    <category term="cs.CL"/>
    <category term="cs.LG"/>
  </entry>
</feed>`;

interface ServiceRequest {
  readonly url: URL;
  readonly headers: Headers;
}

/** Answers Wikipedia and arXiv from the bodies above; every other request goes to the model replay. */
async function withServices<T>(run: () => Promise<T>): Promise<{ result: T; calls: ServiceRequest[] }> {
  const calls: ServiceRequest[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === "en.wikipedia.org") {
      calls.push({ url, headers: new Headers(init?.headers) });
      return Response.json(SUMMARY);
    }
    if (url.host === "export.arxiv.org") {
      calls.push({ url, headers: new Headers(init?.headers) });
      return new Response(FEED, { headers: { "content-type": "application/atom+xml" } });
    }
    return previous(input, init);
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

test("the agent reads Wikipedia and arXiv with no approval handler, and answers from both", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: RECORDED }, () => withServices(main));
  const { result, calls } = run;

  assert.equal(result.content, ANSWER);
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [["wikipedia_summary", true], ["arxiv_search", true]]);

  const [wiki, arxiv] = calls;
  assert.equal(wiki!.url.pathname, "/api/rest_v1/page/summary/Transformer_(deep_learning_architecture)");
  assert.equal(wiki!.headers.get("user-agent"), "my-research-bot/1.0 (ops@example.org)");
  assert.equal(wiki!.headers.get("api-user-agent"), "my-research-bot/1.0 (ops@example.org)");
  assert.equal(arxiv!.url.origin + arxiv!.url.pathname, "https://export.arxiv.org/api/query");
  assert.equal(arxiv!.url.searchParams.get("search_query"), "all:attention AND all:is AND all:all AND all:you AND all:need");
  assert.equal(arxiv!.url.searchParams.get("max_results"), "1");
  assert.equal(arxiv!.headers.get("user-agent"), "my-research-bot/1.0 (ops@example.org)");

  const seen = requests[1]!.view.toolResults.map((r) => JSON.parse(r.output));
  assert.equal(seen[0].url, "https://en.wikipedia.org/wiki/Transformer_(deep_learning_architecture)");
  assert.deepEqual(seen[1].results[0].authors, ["Ashish Vaswani", "Noam Shazeer"]);
  assert.equal(seen[1].results[0].pdfUrl, "https://arxiv.org/pdf/1706.03762v7");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "wikipedia_summary: ok",
    "arxiv_search: ok",
    `answer: ${ANSWER}`
  ]);
});
