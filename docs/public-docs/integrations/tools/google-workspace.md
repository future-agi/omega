# Google Workspace
<!-- page: type=integration status=ready evidence=ci-replay vendor=google package=@omega/core import=@omega/core applies-to=sdk -->

Give an agent tools to search and read Gmail, Google Drive and Google Sheets, and to draft mail, create files and change cells after a person approves. `createGoogleWorkspaceTools` calls Google's REST APIs with an OAuth access token your application supplies.

## When to use

- **Questions your mail answers:** an agent searches Gmail and reads the messages it finds ([minimal example](#minimal-example)).
- **Replies a person signs off:** `gmail_create_draft` writes a draft only when your `approveTool` handler approves it ([Draft mail behind approval](#draft-mail-behind-approval)).
- **Documents and spreadsheets as context:** `drive_export_file` returns a Google Doc as text and `sheets_get_values` returns cell rows ([Options](#options)).

## When not to use

- **Mail sent with no person in the loop:** the send tool asks for approval on every call; keep automatic sends in your own code with [Require approval](../../how-to/tools/require-approval.md) in mind.
- **An API Google does not cover here, such as Calendar:** import its OpenAPI document with [OpenAPI tools](openapi.md).
- **Files you need as binary:** the Drive tools read text only ([Limits](#limits)).

## At a glance

<!-- table: matrix -->
| Capability | Gmail | Drive | Sheets |
| --- | --- | --- | --- |
| Search | yes | yes | no |
| Read | yes | yes | yes |
| Write behind approval | yes | yes | yes |
| Paging with nextPageToken | yes | yes | no |

- **Import:** `import { createGoogleWorkspaceTools } from "@omega/core"`.
- **Credentials:** an OAuth 2.0 access token, as `accessToken` or a `getAccessToken()` callback. It is sent only in the `Authorization` header, not in a URL, a result or an error.
- **Read tools:** `gmail_search_messages`, `gmail_get_message`, `drive_search_files`, `drive_get_file`, `drive_export_file`, `drive_download_file` and `sheets_get_values`. They are read-only, open-world and `risk: "low"`, so a run executes them without asking.
- **Write tools:** `gmail_create_draft`, `gmail_send_draft`, `drive_create_file`, `sheets_append_values` and `sheets_update_values`. They are destructive and `risk: "high"`, so a run asks the `approveTool` handler first and refuses the call when there is none.
- **Sending:** `gmail_send_draft` is on by default and asks for approval on every call; `allowSend: false` leaves it out.
- **Tested:** CI runs the example with the model's turns replayed and Google answered by a recording stand-in for `fetch`; CI does not call Google.

<details><summary>Source</summary>

`createGoogleWorkspaceTools` and `GoogleWorkspaceError` are in `packages/core/src/connectors/google-workspace.ts`, with their cases in `packages/core/src/connectors/google-workspace.test.ts`.

</details>

## Set up

<!-- steps -->
### Get an access token

Create an OAuth client in the Google Cloud console and sign the user in with the scopes your tools need. Each tool's `annotations.auth` lists its scope: `gmail.readonly` and `gmail.compose`, `drive.readonly` and `drive.file`, `spreadsheets.readonly` and `spreadsheets`.

### Pass the token

Give the tools a `getAccessToken` callback (1) that returns the current token. It runs before every request, so your sign-in code can refresh an expired token there. `tools` (2) picks the tools the agent gets.

<!-- include: examples/docs/integrations/tools/google-workspace.ts#L1-L16 -->
```ts
import { createGoogleWorkspaceTools, runAgent, type ToolApprovalHandler } from "@omega/core";

/** The host's current Google OAuth access token, such as one your sign-in flow refreshed. */
function googleAccessToken(): string {
  const token = process.env.GOOGLE_ACCESS_TOKEN;
  if (token === undefined) throw new Error("Set GOOGLE_ACCESS_TOKEN to an OAuth access token.");
  return token;
}

/** Summarise unread mail with the read tools. */
export async function main(googleFetch: typeof fetch = fetch) {
  const tools = createGoogleWorkspaceTools({
    getAccessToken: googleAccessToken, // (1)
    tools: ["gmail_search_messages", "gmail_get_message"], // (2)
    fetch: googleFetch,
  });
```
<!-- /steps -->

## Minimal example

The agent gets the two Gmail read tools and answers from a search. `googleFetch` is the `fetch` the tools call: the test passes a stand-in for Google there, and your application leaves it at the default.

<!-- include: examples/docs/integrations/tools/google-workspace.ts#L17-L25 -->
```ts
  const result = await runAgent({
    name: "Inbox",
    instructions: "Find the user's mail with gmail_search_messages, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "What unread mail do I have from Alice?");
  console.log(result.content);
  return result;
}
```

`gmail_search_messages` returns `{ messages, nextPageToken }`, with each message's id, thread id, From, To, Subject, Date and snippet. `gmail_get_message` adds the `text/plain` body and the names of the attachments.

> [!NOTE]
> Tested in CI against fixture model responses and a stand-in for Google's APIs; CI does not call Google or a model vendor.

## Draft mail behind approval

`gmail_create_draft` writes a plain-text draft and sends nothing. Pass an `approveTool` handler (3): it receives the tool name, `risk: "high"` and the exact recipients, subject and body, and Gmail is called only when it returns `approved: true`.

<!-- include: examples/docs/integrations/tools/google-workspace.ts#L27-L43 -->
```ts
/** Draft a reply; the approval handler decides before Gmail is called. */
export async function draftReply(
  approveTool: ToolApprovalHandler,
  googleFetch: typeof fetch = fetch,
) {
  const tools = createGoogleWorkspaceTools({
    getAccessToken: googleAccessToken,
    tools: ["gmail_create_draft"],
    fetch: googleFetch,
  });
  return runAgent({
    name: "Assistant",
    instructions: "Draft replies with gmail_create_draft. Never send mail.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "Draft a reply to alice@example.com saying the plan looks good.", { approveTool }); // (3)
}
```

A refusal reaches the model as a failed tool result. To let an approved draft go out, the agent calls `gmail_send_draft`, which sends a draft by id, again only after approval. That approval request shows only the draft id, so review the draft, as `gmail_create_draft` returned it or in Gmail, before you approve the send.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `accessToken` | `string` | — | A fixed OAuth access token. Give this or `getAccessToken`. |
| `getAccessToken` | `(signal) => string \| Promise<string>` | — | Returns the current token before each request. |
| `fetch` | `typeof fetch` | `globalThis.fetch` | The `fetch` the tools call. |
| `timeoutMs` | `number` | `30000` | Deadline for one tool call, across its requests. |
| `allowSend` | `boolean` | `true` | `false` leaves out `gmail_send_draft`. |
| `tools` | `GoogleWorkspaceToolName[]` | every tool | The tools to return. |
| `maxDownloadBytes` | `number` | `1000000` | Most bytes an export or download reads. |
| `maxUploadBytes` | `number` | `1000000` | Most bytes `drive_create_file` uploads. |
| `maxBodyChars` | `number` | `20000` | Most characters of a mail body. |
| `maxCells` | `number` | `10000` | Most cells `sheets_get_values` returns. |

Give exactly one of `accessToken` and `getAccessToken`. A `getAccessToken` that throws fails the call with code `token_unavailable`, and its error is not passed on. `fetch` lets a test or a proxy answer instead of Google.

`timeoutMs` covers the whole call: a search that reads each message's headers counts every request. A call past it fails with code `timeout`, and one whose run is cancelled fails with `aborted`.

`allowSend` is on by default; with `allowSend: false` an agent can draft mail but not send it. `tools` picks a subset in the default order; naming `gmail_send_draft` with `allowSend: false` throws.

`maxDownloadBytes`, `maxBodyChars` and `maxCells` keep results small enough for the model. A longer file, body or range is cut and the result has `truncated: true`. A range whose response is over 4 MB returns the rows that arrived whole, also with `truncated: true`. `maxUploadBytes` refuses larger content with `upload_too_large` before any request.

## Limits

> [!WARNING]
> **Limits.**
> - `gmail_search_messages` returns at most 25 messages per call and `drive_search_files` at most 100 files; pass `nextPageToken` back as `pageToken` for more.
> - Drafts are plain text. The tools do not read or add attachments.
> - `drive_download_file` reads text types only and refuses other files with `unsupported_type`. `drive_export_file` exports a Doc as text, Markdown or HTML, the first sheet of a spreadsheet as CSV, and slides as text.
> - `sheets_append_values` and `sheets_update_values` store values as given (`RAW`) unless the call asks for `USER_ENTERED`, which also accepts formulas. `sheets_update_values` sends a `null` cell as an empty string, which clears it.
> - Drive refuses to export a file whose export is over 10 MB (HTTP 403, `exportSizeLimitExceeded`).
> - `drive_search_files` searches the user corpus: files the user owns, opened or was given, not every file of a shared drive.
> - `gmail_search_messages` leaves out a message deleted between the search and its header read.
> - Errors are `GoogleWorkspaceError`s with the service, the HTTP status and Google's error code, not Google's message, the request or the token.

## Related

<!-- cards -->
- [Require approval](../../how-to/tools/require-approval.md): approval handlers, and what a refused call returns.
- [Tool sources](index.md): the other ways to give an agent tools.
- [OpenAPI](openapi.md): tools from any HTTP API with an OpenAPI document.
<!-- /cards -->
