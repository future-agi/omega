# Read YouTube and reply to comments from an agent
<!-- page: type=how-to status=ready backed-by=examples/docs/integrations/tools/youtube.ts applies-to=sdk -->

Give an agent tools that search YouTube and read videos, channels, playlists and comments, and reply, add to a playlist or delete a comment, with every write held for your approval.

## When to use

- **An agent answers questions about videos, channels or playlists** ([Create the tools](#create-the-tools)).
- **An agent replies to comments or fills a playlist, and a person or a rule approves each write** ([Allow the writes you want](#allow-the-writes-you-want)).
- **A read-only research agent with an API key** ([Credentials](#credentials)).

## When not to use

- **Uploading or editing videos:** these tools do not cover them. Make tools from an OpenAPI document ([OpenAPI tools](openapi.md)).
- **Facts the agent should keep between runs:** store them in Omega memory instead ([Memory stores](../../memory/stores.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A Google OAuth 2.0 access token with a YouTube scope in `YOUTUBE_ACCESS_TOKEN`, or an API key for reads. This module does not obtain tokens: get one from your own OAuth flow or a managed connector, and pass `getToken` if it rotates.
- Read [Approvals](../../components/approvals-and-hitl.md): the write tools go through the approval gate.

`createYouTubeTools` returns nine tools:

| Tool | Does | Approval |
| --- | --- | --- |
| `youtube_search` | Searches videos, channels or playlists (100 quota units a page) | Not asked |
| `youtube_get_videos` | Reads up to 50 videos by id | Not asked |
| `youtube_get_channel` | Reads a channel by id or handle | Not asked |
| `youtube_list_playlist_items` | Lists a playlist's videos | Not asked |
| `youtube_list_comment_threads` | Lists a video's top-level comments | Not asked |
| `youtube_list_captions` | Lists a video's caption tracks (metadata only) | Not asked |
| `youtube_reply_to_comment` | Replies to a comment | Asked |
| `youtube_add_to_playlist` | Adds a video to a playlist | Asked |
| `youtube_delete_comment` | Deletes a comment (critical risk) | Asked |

## Steps

<!-- steps -->
### Allow the writes you want

<!-- include: examples/docs/integrations/tools/youtube.ts#L5-L11 -->
```ts
// Stands in for your review step: it allows comment replies and refuses every other write.
export const approveTool: ToolApprovalHandler = (request) => {
  console.log(`approval asked: ${request.toolName} (${request.risk})`);
  return request.toolName === "youtube_reply_to_comment"
    ? { approved: true, reviewerId: "editor" }
    : { approved: false, reason: "Only comment replies are allowed." };
};
```

The write tools are destructive, so the runtime calls `approveTool` before each one runs. With no handler, every write is refused and nothing is sent to YouTube. Replace this handler with your review step.

### Create the tools

<!-- include: examples/docs/integrations/tools/youtube.ts#L13-L19 -->
```ts
export async function main(question: string, fetch?: YouTubeFetch) {
  const token = process.env.YOUTUBE_ACCESS_TOKEN;
  if (token === undefined) throw new Error("Set YOUTUBE_ACCESS_TOKEN to a Google OAuth 2.0 access token.");
  const tools = createYouTubeTools({
    token, // (1)
    ...(fetch === undefined ? {} : { fetch })
  });
```

<!-- annotations -->
1. The token goes only in the `Authorization` header.

The other options:

| Option | Default | Does |
| --- | --- | --- |
| `readOnly` | `false` | `true` leaves out the writes. An opt-in protection. |
| `allowDelete` | `true` | `false` leaves out only `youtube_delete_comment`. With the default, the delete is offered and asks approval on every call. |
| `fetch` | `globalThis.fetch` | The HTTP client. |
| `timeoutMs` | 30,000 | Milliseconds a request may take. |
| `maxResults` | 25 | The most items a list returns, at most 50. |
| `maxPages` | 3 | The most pages a list reads, at most 20. |

`readOnly` and `allowDelete` take `true` or `false`; leaving one out takes its default. Any other value throws a `TypeError` when the tools are created, such as `createYouTubeTools: readOnly must be true or false.`

### Run the agent

<!-- include: examples/docs/integrations/tools/youtube.ts#L21-L34 -->
```ts
  const result = await runAgent(
    {
      name: "Channel helper",
      instructions: "Look videos up with youtube_get_videos, then make the change the user asks for.",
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
<!-- /steps -->

## Credentials

Give exactly one of `token`, `getToken` and `apiKey`. A token or `getToken` (called for each request) is an OAuth 2.0 bearer and can read and write. An `apiKey` can only read, so the write tools are left out; it is sent in the `x-goog-api-key` header, not in the URL. YouTube needs an OAuth token to list captions, so `youtube_list_captions` can fail with `unauthorized` or `forbidden` under an API key.

## Check that it works

The test runs the example against recorded model replies and a fake YouTube API. It checks that the read runs unasked, that the approved reply is sent, and that a refused write sends no request.

<!-- verified-by: examples/docs/integrations/tools/youtube.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only integrations/tools/youtube
```

## Limits

> [!WARNING]
> **Limits.**
> - A list follows `nextPageToken` up to `maxPages` pages and `maxResults` items, and sets `truncated` to `true`.
> - A rate-limited (429) read is retried once after `Retry-After`, at most 5 seconds. A write is not retried.
> - Ids are checked before any request: videos 11 characters, channels `UC` and 22, handles `@` and 3 to 30, text at most 10,000 characters.
> - Google's daily quota applies; a search costs 100 units a page.

## If something goes wrong

A failed call throws `YouTubeToolError` with a `code`, the HTTP `status` and Google's short `reason`, such as `quotaExceeded`. The message, the response and the credential are left out.

- **`unauthorized` (401).** The token expired or is wrong.
- **`forbidden` (403).** The scope is missing, the quota is spent, or the account cannot do this.
- **`not_found` (404).** The video, playlist or comment does not exist.
- **`rate_limited` (429).** Wait and ask again.

## Related

<!-- cards -->
- [Approvals](../../components/approvals-and-hitl.md): approval handlers, risk thresholds and refusals.
- [Jira and Linear](jira-linear.md): another connector with the same approval pattern.
<!-- /cards -->
