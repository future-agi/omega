# Jira and Linear
<!-- page: type=integration status=ready evidence=ci-replay vendor=omega package=@omega/core import=@omega/core applies-to=sdk -->

Give an agent tools to search and read Jira Cloud and Linear issues, and to create issues, comment and change an issue's status when a person approves. `createJiraTools` and `createLinearTools` each return two read tools and three write tools.

## When to use

- **Questions your tracker answers:** an agent finds and reads issues with `jira_search_issues` or `linear_search_issues` ([minimal example](#minimal-example)).
- **Triage that files or updates issues:** the write tools run only when your `approveTool` handler approves them ([Approve writes](#approve-writes)).
- **Tokens that rotate:** `getToken` is asked for the token before each request ([Set up](#set-up)).

## When not to use

- **Another tracker, or endpoints these tools leave out:** import the vendor's API with [OpenAPI tools](openapi.md), or connect its server with [MCP servers](mcp.md).
- **Writes nobody reviews:** there is no unattended write mode. Each write is `destructive` with `risk: "high"` ([Require approval](../../how-to/tools/require-approval.md)).

## At a glance

<!-- table: matrix -->
| Tool | Jira | Linear | Needs approval |
| --- | --- | --- | --- |
| Search issues | `jira_search_issues` (JQL) | `linear_search_issues` (text) | no |
| Read an issue with its comments | `jira_get_issue` | `linear_get_issue` | no |
| Create an issue | `jira_create_issue` | `linear_create_issue` | yes |
| Add a comment | `jira_add_comment` | `linear_add_comment` | yes |
| Change the status | `jira_transition_issue` | `linear_update_issue_state` | yes |

- **Import:** `import { createJiraTools, createLinearTools } from "@omega/core"`.
- **APIs:** the Jira Cloud REST API v3 of one site, and Linear's GraphQL API.
- **Tools:** read tools are read-only, open-world and `risk: "low"`, so a run executes them without asking. Write tools are destructive and `risk: "high"`, so a run asks the `approveTool` handler first and refuses the call when there is none.
- **Tested:** CI runs the example against a local stand-in that answers in Jira's and Linear's wire formats, with the model's turns replayed. The connector's unit tests cover every tool's request and result.

<details><summary>Source</summary>

`createJiraTools`, `createLinearTools`, `JiraToolError` and `LinearToolError` are in `packages/core/src/connectors/jira-linear.ts`, with their cases in `packages/core/src/connectors/jira-linear.test.ts`.

</details>

## Set up

<!-- steps -->
### Sign in to Jira

Create an API token for your Atlassian account, then pass the site (1), the account email and the token. With `email`, the token goes in a Basic header. For an OAuth 2.0 access token, leave out `email` and pass the site's `cloudId`: the token goes in a Bearer header, through Atlassian's gateway. `getToken` (2) is called before each request, so a rotated token is picked up.

<!-- include: examples/docs/integrations/tools/jira-linear.ts#L1-L10 -->
```ts
import { createJiraTools, createLinearTools, runAgent, type ToolApprovalHandler } from "@omega/core";

/** Jira tools for one site, signed in with an Atlassian account email and API token. */
export function jiraTools(siteUrl = "https://your-team.atlassian.net") {
  return createJiraTools({
    siteUrl, // (1)
    email: process.env.JIRA_EMAIL ?? "you@example.com",
    getToken: () => process.env.JIRA_API_TOKEN ?? "", // (2)
  });
}
```

### Sign in to Linear

Create a personal API key in Linear's settings. It is sent as the whole `Authorization` header. For an OAuth 2.0 access token, set `authScheme: "bearer"`.

<!-- include: examples/docs/integrations/tools/jira-linear.ts#L12-L15 -->
```ts
/** Linear tools, signed in with a personal API key. */
export function linearTools(endpoint = "https://api.linear.app/graphql") {
  return createLinearTools({ endpoint, getToken: () => process.env.LINEAR_API_KEY ?? "" });
}
```
<!-- /steps -->

The tools do not return, log or trace the token, and errors leave it out.

## Minimal example

The agent gets the five Jira tools and answers from one search.

<!-- include: examples/docs/integrations/tools/jira-linear.ts#L17-L27 -->
```ts
/** Answer a question from Jira with the read tools; nothing here needs approval. */
export async function main(siteUrl?: string) {
  const result = await runAgent({
    name: "Triage",
    instructions: "Answer from Jira. Search with jira_search_issues, then read with jira_get_issue.",
    model: "openai:gpt-4o-mini",
    tools: jiraTools(siteUrl),
  }, "What is the newest open bug in the OPS project?");
  console.log(result.content);
  return result;
}
```

`jira_search_issues` returns `{ issues, nextPageToken }`, where each issue holds its key, summary, status, assignee, priority, type, update time and browse URL. The model sees no email addresses or account ids.

> [!NOTE]
> Tested in CI against a local Jira stand-in and fixture model responses; CI does not call Jira, Linear or a model vendor.

## Approve writes

Pass an `approveTool` handler (3). It receives the tool name, the exact arguments and `risk: "high"`, and the write runs only when it returns `approved: true`.

<!-- include: examples/docs/integrations/tools/jira-linear.ts#L29-L37 -->
```ts
/** File a Linear follow-up; the approval handler decides before anything is created. */
export async function fileFollowUp(approveTool: ToolApprovalHandler, endpoint?: string) {
  return runAgent({
    name: "Planner",
    instructions: "Create Linear issues with linear_create_issue in team ENG (id team-eng).",
    model: "openai:gpt-4o-mini",
    tools: linearTools(endpoint),
  }, "File a follow-up to rotate the build host's logs.", { approveTool }); // (3)
}
```

A refusal reaches the model as a failed tool result, and nothing is sent to Linear. The test runs both answers.

## Options

Both factories take a credential and the same transport options.

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `siteUrl` | `string` | required | Jira only: the site, such as `https://your-team.atlassian.net`. |
| `email` | `string` | none | Jira only: the Atlassian account email; with it the token is an API token. |
| `cloudId` | `string` | none | Jira only: the site's cloud id, for requests through Atlassian's gateway. |
| `authScheme` | `"api-key"` \| `"bearer"` | `"api-key"` | Linear only: how the token is sent. |
| `endpoint` | `string` | `https://api.linear.app/graphql` | Linear only: the GraphQL endpoint. |
| `token` | `string` | none | The token. Give this or `getToken`. |
| `getToken` | `() => string \| Promise<string>` | none | Called before each request for the token. |
| `fetch` | `typeof fetch` | `globalThis.fetch` | The `fetch` requests go through. |
| `timeoutMs` | `number` | `30000` | Most time one request may take, at most 2147483647 (a longer timer would fire at once). |
| `maxResults` | `number` | `50` | Most issues one search returns, at most 100. |
| `maxTextChars` | `number` | `4000` | Longest description or comment a tool returns. |

Without `email`, Jira needs `cloudId`. With `cloudId`, requests go to `https://api.atlassian.com/ex/jira/<cloudId>`, which OAuth 2.0 access tokens and scoped API tokens need, and issue links still use `siteUrl`.

`siteUrl` and `endpoint` must use `https`; plain `http` is accepted only for a loopback host, such as a local stand-in. A URL with a user name, a query or a fragment is refused.

Give exactly one of `token` and `getToken`. A `getToken` that throws fails the call with reason `credentials`, and its error text is dropped.

`timeoutMs` covers each request: reading the token, sending it and reading the response body. The run's cancel signal stops a request at any of those points.

`maxResults` is the most issues one search returns. The tool's input schema refuses a larger `maxResults` (Jira) or `first` (Linear), a call made outside the schema is cut to `maxResults`, and a page size that is not a whole number of at least 1 fails with `invalid_input`. Use `nextPageToken` (Jira) or `endCursor` (Linear) to read the next page. `jira_get_issue` and `linear_get_issue` return 10 comments unless the call asks for up to 50.

Jira descriptions and comments arrive in Atlassian document format. The tools turn them into plain text, and turn plain text into one paragraph per line when they write. Text longer than `maxTextChars` is cut and ends with `…`.

## Limits

> [!WARNING]
> **Limits.**
> - Jira support covers Jira Cloud only. Jira Data Center uses another API version and is not tested.
> - Each search returns one page of at most 100 issues.
> - Text formatting such as tables, mentions and code blocks is flattened to plain text when Jira issues are read, and written as plain paragraphs.
> - `jira_transition_issue` uses the transitions the issue's workflow allows at the time of the call. A transition with required screen fields fails with Jira's 400.
> - `linear_create_issue` takes a team id, not a team key.
> - Errors carry an operation, a reason, the HTTP status and, for Linear, the first GraphQL error code. Their messages do not hold the token, the call's input or the vendor's response text. A Jira 400 lists the rejected field names in `fields`, and an unknown transition or state lists the names on offer in `available`.

## Related

<!-- cards -->
- [Require approval](../../how-to/tools/require-approval.md): approval handlers, and what a refused call returns.
- [Tool sources](index.md): the other ways to give an agent tools.
- [OpenAPI tools](openapi.md): tools from any HTTP API's OpenAPI document.
<!-- /cards -->
