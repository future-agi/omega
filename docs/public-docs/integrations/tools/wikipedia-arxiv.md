# Wikipedia and arXiv
<!-- page: type=integration status=ready evidence=ci-replay vendor=omega package=@omega/core import=@omega/core applies-to=sdk -->

Give an agent read-only tools that search Wikipedia, read a page's summary or text, search arXiv and read one paper's metadata. `createWikipediaArxivTools` builds all five, and neither service needs a key or an account.

## When to use

- **Encyclopedic facts the model may not know or may misremember:** `wikipedia_summary` and `wikipedia_extract` read the page itself ([Minimal example](#minimal-example)).
- **Research questions that need papers:** `arxiv_search` and `arxiv_get_paper` return titles, authors, abstracts and PDF links ([wikipedia-arxiv.ts](../../../../examples/docs/integrations/tools/wikipedia-arxiv.ts)).
- **Lookups with no key to manage:** both services are public and read-only ([Set up](#set-up)).

## When not to use

- **You need the open web, news or vendor docs:** use [Web search](web-search.md).
- **You know the URL of the page you want:** read it with `web_fetch` from the [Built-in toolkit](built-in-toolkit.md).
- **You need full paper text, not metadata:** download the PDF from `pdfUrl` and read it with the [Built-in toolkit](built-in-toolkit.md).

## At a glance

<!-- table: matrix -->
| Tool | Reads | Results per call | Pagination |
| --- | --- | --- | --- |
| `wikipedia_search` | Action API search, snippets as plain text | 1 to 20, default 5 | `offset`, up to 10,000; `nextOffset` |
| `wikipedia_summary` | REST page summary, redirects followed | one page | no |
| `wikipedia_extract` | Action API plain-text extract | one page, up to `maxChars` | no |
| `arxiv_search` | export API Atom feed | 1 to 50, default 10 | `start`, up to 10,000; `nextStart` |
| `arxiv_get_paper` | export API Atom feed, by id | one paper | no |

- **Import:** `import { createWikipediaArxivTools } from "@omega/core"`. `createWikipediaTools` and `createArxivTools` return the three Wikipedia tools or the two arXiv tools.
- **Annotations:** every tool is read-only, idempotent, open-world and `risk: "low"`, with no auth, so a run executes it without an approval handler.
- **Languages:** any Wikipedia edition, such as `en`, `de` or `simple`, set by `language` on the toolkit or on one call.
- **Errors:** a failed request throws `WikipediaArxivError`, which the model sees as a failed tool result. It carries only `status` and `code`.

## Set up

<!-- steps -->
### Name your application

Wikimedia asks every client to send a User-Agent that names the application and a contact. Pass it as `userAgent`; the tools send it as `User-Agent`, and to Wikipedia also as `Api-User-Agent`, because a browser does not let a page set `User-Agent`.

### Keep the arXiv spacing

arXiv asks for no more than one request every three seconds. The toolkit waits `arxivMinIntervalMs` (3,000 by default) between the starts of two arXiv requests, across both arXiv tools. Wikipedia has no fixed limit for reads; it asks clients to send requests one at a time.
<!-- /steps -->

## Minimal example

<!-- include: examples/docs/integrations/tools/wikipedia-arxiv.ts#L3-L24 -->
```ts
import { createWikipediaArxivTools, runAgent } from "@omega/core";

export async function main() {
  const tools = createWikipediaArxivTools({
    userAgent: "my-research-bot/1.0 (ops@example.org)" // (1) name your app and a contact
  });

  const result = await runAgent(
    {
      name: "Researcher",
      instructions: "Look the topic up on Wikipedia and arXiv, then answer in two sentences.",
      model: "openai:gpt-4o-mini",
      tools // (2) read-only and low risk: they run with no approval handler
    },
    "Who introduced the transformer architecture, and in which paper?"
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "ok" : call.error}`); // (3)
  }
  console.log(`answer: ${result.content}`);
  return result;
}
```

1. The User-Agent names your application and a contact address.
2. The tools only read, so the run needs no approval handler or sandbox policy.
3. Each tool result is printed with its status; a failed request carries a `WikipediaArxivError` message.

> [!NOTE]
> Tested in CI against fixture responses; CI does not call Wikipedia, arXiv or the model vendor.

## Options

`createWikipediaArxivTools(options)`, `createWikipediaTools(options)` and `createArxivTools(options)` take the same options. A bad option throws a `TypeError` when the tools are built. Only the options object's own properties count; one it inherits from a prototype is ignored.

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `userAgent` | `string` | `omega-core-wikipedia-arxiv/1.0` | Sent as `User-Agent`, and to Wikipedia also as `Api-User-Agent`. |
| `language` | `string` | `en` | The Wikipedia edition when a call names none. |
| `timeoutMs` | `number` | `15000` | Per-request timeout, covering the response body. |
| `arxivMinIntervalMs` | `number` | `3000` | Minimum time between the starts of two arXiv requests; `0` turns it off. |
| `extractMaxChars` | `number` | `20000` | The cap on a `wikipedia_extract` text, from 1 to 100,000. |
| `fetch` | `WikipediaArxivFetch` | `globalThis.fetch` | The function every request goes through. |
| `now`, `sleep` | functions | `Date.now`, a timer | The clock and the wait the arXiv spacing uses. |

- **`userAgent`** is printable ASCII, at most 256 characters. Set it in production: the default names Omega, not your application, and Wikimedia may block clients it cannot contact.
- **`language`** is a subdomain of `wikipedia.org`. A call's own `language` overrides it.
- **`timeoutMs`** bounds each request. The run's abort signal also stops a request, and the arXiv wait, as soon as it fires. A timeout fails with code `timeout`, an abort with `aborted`.
- **`arxivMinIntervalMs`** is applied in call order, so concurrent arXiv calls start at least `arxivMinIntervalMs` apart. Only the starts are spaced: a slow response can still overlap the next request. Lower it only for a mirror you run yourself.
- **`extractMaxChars`** caps the text even when the model asks for more; the default `maxChars` of a call is 8,000.
- **`fetch`** takes a proxy, custom TLS or a test double. Without it, `globalThis.fetch` is looked up at each call. It is called without a receiver, so passing `window.fetch` directly works.
- **`now`** and **`sleep`** let a test check the spacing without waiting.

Caps the tools apply to every call, also exported as `WIKIPEDIA_ARXIV_LIMITS`:

| Cap | Value |
| --- | --- |
| Search query or page title | 300 characters |
| arXiv abstract | 5,000 characters, then `summaryTruncated: true` |
| arXiv authors | 50 names, then `authorCount` gives the full count |
| Response body | 4 MiB, then code `response_too_large` |

A count above its cap is reduced to the cap, not refused. Each result is compact JSON: no HTML, thumbnails or raw feed.

## Limits

> [!WARNING]
> **Limits.**
> - `WikipediaArxivError` carries only the HTTP status and the vendor's error code, such as `not_found`, `missingtitle` or `incorrect_id_format`. It does not hold the response body or the request URL, so the vendor's explanation is not shown.
> - A free-text `arxiv_search` query requires every word; to search by field or with `OR`, write an arXiv query such as `au:hinton AND ti:boltzmann`, which is passed as written.
> - `arxiv_get_paper` returns metadata and links, not the paper's text.
> - Results reach the model as the services return them. Nothing screens page text or abstracts for injected instructions.
> - The arXiv spacing holds within one toolkit. Two toolkits, or two processes, each keep their own.
> - CI does not call Wikipedia or arXiv: the example runs against recorded bodies in each service's format, so a change in their format shows up only in use.

## Related

<!-- cards -->
- [Web search](web-search.md): search the open web when an encyclopedia or a paper index is not enough.
- [Tools](../../components/tools.md): how an agent calls a tool and reads its result.
- [Built-in toolkit](built-in-toolkit.md): the file and fetch tools that read a PDF once you have its link.
<!-- /cards -->
