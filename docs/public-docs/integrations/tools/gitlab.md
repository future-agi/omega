# GitLab
<!-- page: type=integration status=ready evidence=ci-replay vendor=gitlab package=@omega/core import=@omega/core applies-to=sdk -->

Give an agent tools that read your GitLab projects, issues, merge requests and files and, after approval, create and comment on issues, comment on merge requests, and close or delete issues. `createGitLabTools` returns eleven tools that call the GitLab REST API (v4) with your access token.

## When to use

- **A triage agent that comments on issues after a check:** the [minimal example](#minimal-example) lists the open issues with a label, then asks to comment on the oldest one.
- **Answers about issues, merge requests and repository files with no way to change them:** set `readOnly` ([Options](#options)).
- **Comments an agent may post on its own, with everything else sent to a person:** the `approveTool` policy in the [minimal example](#minimal-example) approves comments and refuses the rest.

## When not to use

- **Reacting to GitLab events, such as a new merge request.** Receive GitLab's webhooks with [signed webhooks](../channels/signed-webhooks.md) and start a run from the handler.
- **Reading diffs or running pipelines.** These tools return a merge request's title, description, branches and the number of changed files, not its diff, and they do not touch CI. Use the [OpenAPI tools](openapi.md) for those endpoints.
- **GitLab endpoints these tools do not cover.** Import GitLab's OpenAPI document with the [OpenAPI tools](openapi.md).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Search projects; list and read issues and merge requests | yes | Follows GitLab's own paging up to `maxPages` and `maxResults` |
| Read a repository text file | yes | At most 32 768 bytes; the result says when it was cut |
| Create, comment on and close issues; comment on merge requests | yes | Each call needs approval |
| Delete an issue | yes | On by default; needs approval; `allowDelete: false` removes it |
| Self-managed GitLab | yes | An `https` origin as `baseUrl` |
| Diffs, pipelines, merge or approve a merge request | no | Not covered |

- **Import:** `createGitLabTools` from `@omega/core`.
- **Token:** a project or group access token with the least role and scope that fits, passed as `token` or returned by `getToken`. It is sent in the `PRIVATE-TOKEN` header only.
- **Errors:** `GitLabToolError`, with a `code`, the HTTP `status` and GitLab's machine error code as `gitlabCode`.

| Tools | Annotations |
| --- | --- |
| `gitlab_search_projects`, `gitlab_list_issues`, `gitlab_get_issue`, `gitlab_list_merge_requests`, `gitlab_get_merge_request`, `gitlab_get_file` | read-only, risk `low` |
| `gitlab_create_issue`, `gitlab_comment_issue`, `gitlab_comment_merge_request`, `gitlab_close_issue` | destructive, risk `high` |
| `gitlab_delete_issue` | destructive, risk `critical` |

Every tool declares the `source-code`, `work-item` and `person-name` data classes and a header-token `auth` requirement, so a contract policy can deny it.

## Set up

<!-- steps -->
### Create an access token

In GitLab, open the project, then **Settings**, **Access tokens**, and create a project access token. Pick the lowest role that works: Reporter reads, Developer comments and creates issues, and Owner can delete issues. Use the `read_api` scope for a read-only agent and `api` for one that writes.

### Pass the token to the tools

Read the token from your secret store or an environment variable such as `GITLAB_TOKEN`, and pass it as `token`. For a token that rotates, pass `getToken` instead; it is called on every request. For a self-managed server, also pass its `https` origin as `baseUrl`.
<!-- /steps -->

> [!CAUTION]
> A comment, a closed issue and a deleted issue are visible to your team. A deleted issue cannot be restored from the agent.

## Minimal example

<!-- include: examples/docs/integrations/tools/gitlab.ts#L3-L30 -->
```ts
import { createGitLabTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.GITLAB_TOKEN;
  if (!token) throw new Error("Set GITLAB_TOKEN to a project access token with the api scope.");
  const gitlab = createGitLabTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Triage",
      instructions: "List the open issues with the label you are given, then comment on the oldest one.",
      model: "openai:gpt-4o-mini",
      tools: gitlab
    },
    "In acme/app, find the open issues labeled bug and ask the reporter of the oldest one for a reproduction.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "gitlab_comment_issue"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "comments are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

```

1. The token goes only into the `PRIVATE-TOKEN` header. It does not appear in a URL, a tool result, an error or a trace. `allowDelete: false` leaves the delete tool out.
2. The policy approves comments by tool name. Closing an issue is risk `high`, so the runtime asks `approveTool` first, and this policy refuses it.

The model lists the issues with no approval, because read tools are read-only and low risk. Without an `approveTool` handler, the runtime refuses every write, and nothing reaches GitLab.

> [!NOTE]
> Tested in CI against fixture responses; CI does not call GitLab.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `token` | `string` | — | A GitLab access token. Pass this or `getToken`. |
| `getToken` | `() => string \| Promise<string>` | — | Returns the token for each request. Pass this or `token`. |
| `baseUrl` | `string` | `"https://gitlab.com"` | An `https` origin: no path, query, fragment or credentials. |
| `readOnly` | `boolean` | `false` | Return only the six read tools. Only `true` or `false` is accepted. |
| `allowDelete` | `boolean` | `true` | Include `gitlab_delete_issue`. Only `true` or `false` is accepted. |
| `maxResults` | `number` | `25` | The most records one list call returns, from 1 to 100. |
| `maxPages` | `number` | `10` | The most pages one list call follows, from 1 to 100. |
| `timeoutMs` | `number` | `30000` | Milliseconds before a request is aborted: an integer from 1 to 2147483647. |
| `fetch` | `GitLabFetch` | `globalThis.fetch` | The `fetch` each request goes through. |

`token` and `getToken` are the two ways to give the token; pass exactly one, or `createGitLabTools` throws a `TypeError`. When `getToken` throws, the call fails with code `credential_unavailable`, and its message is not kept, so a secret it names stays out of traces.

A boolean option accepts only `true` or `false`. A string such as `"false"`, a number or `null` throws a `TypeError`, so a mistyped setting cannot leave the delete tool on or the write tools in.

`baseUrl` must be an `https` origin. A path such as `/api/v4`, a query, credentials or `http` throw a `TypeError`; the tools add `/api/v4` themselves. A list call follows only the `Link` header or `x-next-page` GitLab sends, and a `Link` to another origin fails the call with code `invalid_response` before any request leaves.

`timeoutMs` bounds each call, including `getToken` and reading the answer, and the run's abort signal also stops it. A timed-out call fails with code `timeout`, a cancelled one with `aborted`. No request is retried.

## Limits

> [!WARNING]
> **Limits.**
> - A project is a numeric id (a positive integer with no leading zero) or a path such as `group/project`; a path has 2 to 20 segments of letters, digits, dots, underscores and hyphens. Anything else is refused before a request.
> - Free text is capped: a search at 256 characters, a title at 255, a description or comment at 20 000, a label at 50 (at most 20 labels, no commas).
> - A file path has no empty, `.` or `..` segment and no leading slash. `gitlab_get_file` returns text only, at most 32 768 bytes, with `truncated` set when it was cut; when the response has a body stream, reading stops at that cap and the rest is cancelled. A binary file fails with code `invalid_response`.
> - Results keep a fixed set of fields. A description is cut at 4 000 characters and a note at 2 000, `gitlab_get_issue` returns its first 20 notes, and a list result keeps whole records within 65 536 bytes of JSON with `truncated` set when any were left out.
> - Errors carry the HTTP status and GitLab's machine error code only, not GitLab's message, so the model sees `insufficient_scope` but not GitLab's explanation. An error body is read up to 65 536 bytes. A redirect is an `http_error`.
> - A comment, a closed issue and a deleted issue cannot be undone through these tools. Deleting needs the Owner role or an administrator, and a refused attempt maps to code `forbidden`.
> - The example's `approveTool` policy applies to each call by tool name, not to a total: an agent can post several approved comments. Keep a count in the handler, or send comments to a person.

## Related

<!-- cards -->
- [Tools](../../components/tools.md): how tools, annotations and risk work.
- [Approvals and human review](../../components/approvals-and-hitl.md): the `approveTool` handler and its decisions.
- [OpenAPI tools](openapi.md): tools for any other GitLab endpoint.
<!-- /cards -->
