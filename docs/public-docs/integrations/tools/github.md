# Connect an agent to GitHub
<!-- page: type=how-to status=ready backed-by=examples/docs/integrations/tools/github.ts applies-to=sdk -->

Give an agent tools that read and write GitHub issues, pull requests and files, with every write held for your approval.

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A GitHub token in `GITHUB_TOKEN`, with access to the repositories the agent works on. Public reads also work without one, at GitHub's lower anonymous rate limit.
- Read [Approvals and human review](../../components/approvals-and-hitl.md) first.

## Steps

<!-- steps -->
### Create the GitHub tools

`createGitHubTools` returns twelve tools. Eight read: `github_get_repo`, `github_list_issues`, `github_list_pull_requests`, `github_search_issues`, `github_get_issue`, `github_get_pull_request`, `github_get_file` and `github_search_code`. Four write: `github_create_issue`, `github_comment`, `github_put_file` and `github_create_pull_request`.

<!-- include: examples/docs/integrations/tools/github.ts#L1-L9 -->
```ts
// Connect an agent to GitHub: the read tools run on their own, and every write waits for approval.
import { agent, createGitHubTools, runAgent, type ToolApprovalHandler } from "@omega/core";

export async function main(baseUrl = process.env.GITHUB_API_URL ?? "https://api.github.com") {
  // Step 1: create the GitHub tools.
  const github = createGitHubTools({
    token: process.env.GITHUB_TOKEN, // (1)
    baseUrl // (2)
  });
```

1. The token goes only into the `Authorization` header. To read it from a secret store on each request, pass `getToken` instead.
2. For GitHub Enterprise Server, use `https://<host>/api/v3`.

### Give them to an agent

<!-- include: examples/docs/integrations/tools/github.ts#L11-L17 -->
```ts
  // Step 2: give them to an agent.
  const triage = agent({
    name: "Triage",
    instructions: "Triage GitHub issues. Ask the reporter for what is missing.",
    model: "openai:gpt-4o-mini",
    tools: github
  });
```

The read tools are annotated `readOnly` with `risk: "low"`, so they run without asking. The write tools are `destructive` with `risk: "high"`, so the runtime asks your approval handler before each call.

### Decide which writes may run

<!-- include: examples/docs/integrations/tools/github.ts#L19-L24 -->
```ts
  // Step 3: decide which writes may run.
  const approveTool: ToolApprovalHandler = (request) => {
    const approved = request.toolName === "github_comment"; // (3)
    console.log(`${request.toolName}: ${approved ? "approved" : "refused"}`);
    return { approved, reason: approved ? "Comments are allowed." : "Only comments are allowed." };
  };
```

3. This handler approves comments and refuses every other write. The request also carries the call's arguments, so a handler can check the repository or show the text to a person first.

### Run the agent

<!-- include: examples/docs/integrations/tools/github.ts#L26-L31 -->
```ts
  // Step 4: run the agent with the approval handler.
  const result = await runAgent(triage, "Ask for steps to reproduce on the newest open bug in acme/app.", {
    approveTool
  });
  console.log(result.content);
  return result;
```

Without `approveTool`, every write is refused and does not reach GitHub. The reads still run.
<!-- /steps -->

## Check that it works

The example's test runs the agent against a local stand-in for the GitHub API and a recorded model. It checks that the agent lists issues, that its comment reaches GitHub only after approval, and that a refused write sends no request.

<!-- verified-by: examples/docs/integrations/tools/github.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/tools/github.test.ts
```

To try it against GitHub, set `GITHUB_TOKEN` and an OpenAI key, change `acme/app` to a repository you own, and run the example.

## If something goes wrong

A failed call throws `GitHubApiError`. It carries the HTTP `status` and GitHub's error `code` and nothing else: no response body, request or token.

- **`status` 401:** the token is missing, expired or mistyped.
- **`status` 403 or 404 on a repository you can see in the browser:** the token lacks access to it. A fine-grained token needs the repository and the permission each tool uses, such as Issues for `github_comment`.
- **`status` 409 or 422 from `github_put_file`:** an existing file needs its current `sha`. Get it with `github_get_file` first.
- **`code` `timeout`:** a request took longer than `timeoutMs` (default 30 seconds).
- [Tools and MCP](../../help/troubleshooting/tools-and-mcp.md): the model calls a tool with bad arguments.

<details><summary>Limits on each call</summary>

- A list or search call returns one page: at most `maxPerPage` items (default 30, at most 100), and `page` 1 to 10. `hasMore` says whether GitHub has another page.
- `github_get_issue` and `github_get_pull_request` return at most `maxComments` comments (default 30). A body longer than `maxBodyChars` (default 4000) is cut and marked `bodyTruncated`.
- `github_get_file` returns at most `maxFileBytes` (default 100000) of a file, marked `truncated` when cut, and no content for a binary file.

</details>

## Related

<!-- cards -->
- [Approvals and human review](../../components/approvals-and-hitl.md): every way to answer an approval request.
- [Call a REST API](../../how-to/tools/call-a-rest-api.md): build a tool for an API that has no connector.
- [Tools](../../components/tools.md): annotations, risk and every option of a tool.
<!-- /cards -->
