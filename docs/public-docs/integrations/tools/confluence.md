# Read and write Confluence pages from an agent
<!-- page: type=how-to status=ready backed-by=examples/docs/integrations/tools/confluence.ts applies-to=sdk -->

Give an agent tools that search Confluence and read pages, and update or create pages with every write held for your approval, and load pages as documents for retrieval.

## When to use

- **An agent answers from your team's Confluence wiki** ([Create the tools](#create-the-tools)).
- **An agent updates or adds pages, and a person or a rule approves each write** ([Allow the writes you want](#allow-the-writes-you-want)).
- **You want wiki pages in a retrieval index** ([Load pages for retrieval](#load-pages-for-retrieval)).

## When not to use

- **Facts the agent should keep between runs:** store them in Omega memory instead ([Memory stores](../../memory/stores.md)).
- **Confluence Data Center or Server:** these tools call the Cloud REST API. Make tools from an OpenAPI document instead ([OpenAPI tools](openapi.md)).

## Before you start

- A built checkout (`pnpm install && pnpm build`).
- Confluence Cloud credentials: Atlassian account email + API token, or OAuth 2.0 access token + `cloudId`. `siteUrl` must be the site root (e.g. `https://your-team.atlassian.net`, without `/wiki`; a path throws `TypeError`).
- Familiarity with [Approvals](../../components/approvals-and-hitl.md): write tools pass through the approval gate.

`createConfluenceTools` returns seven tools:

| Tool | Does | Approval |
| --- | --- | --- |
| `confluence_search` | Searches with a CQL query | Not asked |
| `confluence_list_spaces` | Lists spaces | Not asked |
| `confluence_list_pages` | Lists a space's current pages | Not asked |
| `confluence_get_page` | Reads a page as plain text, with its version number | Not asked |
| `confluence_get_page_children` | Lists a page's child pages | Not asked |
| `confluence_create_page` | Creates a page in a space, optionally under a parent | Asked |
| `confluence_update_page` | Replaces a page's content, given the version number you read | Asked |

Both writes are enabled by default (requiring approval); `readOnly: true` omits them. No delete tool exists.

## Steps

<!-- steps -->
### Allow the writes you want

<!-- include: examples/docs/integrations/tools/confluence.ts#L5-L11 -->
```ts
// Stands in for your review step: it allows page updates and refuses every other write.
export const approveTool: ToolApprovalHandler = (request) => {
  console.log(`approval asked: ${request.toolName} (${request.risk})`);
  return request.toolName === "confluence_update_page"
    ? { approved: true, reviewerId: "editor" }
    : { approved: false, reason: "Only page updates are allowed." };
};
```

The write tools are destructive and `high` risk, so the runtime calls `approveTool` before each one runs. With no handler, every write is refused and nothing is sent to Confluence. Replace this handler with your review step.

### Create the tools

<!-- include: examples/docs/integrations/tools/confluence.ts#L13-L17 -->
```ts
export async function main(question: string, fetch?: ConfluenceFetch) {
  const token = process.env.CONFLUENCE_API_TOKEN, email = process.env.CONFLUENCE_EMAIL, siteUrl = process.env.CONFLUENCE_SITE_URL;
  if (token === undefined || email === undefined || siteUrl === undefined) throw new Error("Set CONFLUENCE_SITE_URL, CONFLUENCE_EMAIL and CONFLUENCE_API_TOKEN.");
  const connection = { siteUrl, email, token, ...(fetch === undefined ? {} : { fetch }) }; // (1)
  const tools = createConfluenceTools(connection);
```

<!-- annotations -->
1. Credentials go only in `Authorization` (Basic for email + token; omit `email` and pass `cloudId` for OAuth 2.0 Bearer via Atlassian's gateway; pass `getToken` for rotating tokens).

Other options: `readOnly` (boolean, default `false`; non-boolean throws `TypeError`), `fetch` (default `globalThis.fetch`), `timeoutMs` (default `30000`), `maxResults` (default `50`, max `250`), `maxPages` (default `5`), and `maxTextChars` (default `20000`). Search CQL caps at 2,000 chars; numeric ids, 1–255 char titles and storage-format XHTML up to 1,000,000 chars validate before requests.

### Run the agent

<!-- include: examples/docs/integrations/tools/confluence.ts#L19-L32 -->
```ts
  const result = await runAgent(
    {
      name: "Wiki keeper",
      instructions: "Find pages with confluence_search, read them with confluence_get_page, then make the change the user asks for.",
      model: "openai:gpt-4o-mini",
      tools
    },
    question,
    { approveTool } // (1)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "done" : call.error}`); // (2)
  }
  console.log(`answer: ${result.content}`);
```

<!-- annotations -->
1. The run passes each write to `approveTool` with the tool's name, arguments and risk.
2. A refused write is a failed tool result with the handler's reason; the model reads it and the run goes on.

`confluence_update_page` takes the `versionNumber` from `confluence_get_page` and sends the next one, so a page someone else changed in between fails with `conflict` and nothing is overwritten.

### Load pages for retrieval

<!-- include: examples/docs/integrations/tools/confluence.ts#L34-L36 -->
```ts
  const documents = await loadConfluencePages({ ...connection, spaceId: "456", maxPages: 10 }); // (1)
  for (const document of documents) console.log(`loaded: ${String(document.metadata.title)} (${document.pageContent.length} characters)`);
  return { result, documents };
```

<!-- annotations -->
1. Give exactly one of `spaceId`, `pageIds` and `cql`. `includeChildren: true` adds each page's descendants (`false` by default; any value other than `true` or `false` throws a `TypeError`); `maxPages` caps the load (100 by default, at most 1,000). `signal` cancels the load and must be an `AbortSignal`.
<!-- /steps -->

`loadConfluencePages` returns one document per page. `pageContent` is the page text and `metadata` holds `source` (the page URL), `pageId`, `title`, `spaceId`, `version` and `lastModified`. 

## Check that it works

The test runs the example against recorded model replies and a fake Confluence API. It checks that the search and the read run unasked, that the approved update sends the next version number, that a refused write sends no request, and that the loader reads the space.

<!-- verified-by: examples/docs/integrations/tools/confluence.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only integrations/tools/confluence
```

## Limits

> [!WARNING]
> **Limits.**
> - The tools call the Confluence Cloud v2 API for spaces and pages and the v1 search endpoint, and follow a next link only when it is a path under `/wiki/` on the same origin, or, for search, the v1 link relative to `/wiki` (`/rest/api/search?...`) that Confluence Cloud returns.
> - A list stops at `maxResults` or `maxPages` and sets `truncated` to `true`.
> - Page text is the storage-format body as plain text: macros and attachments become their text or nothing. A body you write is XHTML as given.
> - Nothing is retried.

## If something goes wrong

A failed call throws `ConfluenceToolError` with a `code` and the HTTP `status`; the model sees `confluence_get_page failed: not_found (HTTP 404)`. The response, the CQL, the page text and the token are left out.

- **`unauthorized` (401) or `forbidden` (403).** The token is wrong, or the account cannot see or change the page.
- **`not_found` (404).** The page or space does not exist, or the account cannot see it.
- **`conflict` (409).** The page changed since you read its version; read it again and retry.
- **`rate_limited` (429).** Wait and ask again.
- **`invalid_input`.** An id, title, body or CQL was refused before any request.

## Related

<!-- cards -->
- [Approvals](../../components/approvals-and-hitl.md): approval handlers, risk thresholds and refusals.
- [Jira and Linear](jira-linear.md): the same Atlassian sign-in for issues.
<!-- /cards -->
