// The GitHub how-to: the agent lists issues with a read tool, and its comment runs only after the
// approval handler approves it. A loopback server stands in for the GitHub API; the model is replayed.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./github.ts";

interface Received {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? undefined : JSON.parse(text);
}

async function startGitHub() {
  const received: Received[] = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    received.push({ method: request.method ?? "GET", path: `${url.pathname}${url.search}`, authorization: request.headers.authorization, body: await readBody(request) });
    response.setHeader("content-type", "application/json");
    if (request.method === "GET" && url.pathname === "/repos/acme/app/issues") {
      response.end(JSON.stringify([{
        number: 7, title: "Crash on start", state: "open", user: { login: "ada" }, labels: [{ name: "bug" }],
        assignees: [], comments: 0, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
        closed_at: null, html_url: "https://github.com/acme/app/issues/7"
      }]));
      return;
    }
    if (request.method === "POST" && url.pathname === "/repos/acme/app/issues/7/comments") {
      response.statusCode = 201;
      response.end(JSON.stringify({ id: 501, html_url: "https://github.com/acme/app/issues/7#issuecomment-501" }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ message: "Not Found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, received, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const TOOLS = [
  "github_get_repo", "github_list_issues", "github_list_pull_requests", "github_search_issues", "github_get_issue",
  "github_get_pull_request", "github_get_file", "github_search_code", "github_create_issue", "github_comment",
  "github_put_file", "github_create_pull_request"
];

/** Sets GITHUB_TOKEN for one test and puts the old value back after it. */
function withToken(t: { after(fn: () => void): void }, value: string): void {
  const before = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = value;
  t.after(() => {
    if (before === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = before;
  });
}

function fixture(write: { name: string; arguments: Record<string, unknown> }): ReplayFixture {
  return {
    exchanges: [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "call_1", name: "github_list_issues", arguments: { owner: "acme", repo: "app", labels: ["bug"] } }]
      }, { tools: TOOLS, userIncludes: ["acme/app"] }),
      replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "call_2", ...write }] }, { toolResultIncludes: ['"number":7'] }),
      replyExchange(MODELS.openai, { id: "03", text: "I asked for steps to reproduce on #7." })
    ]
  };
}

test("the agent reads issues, and its comment runs after approval", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "log", (line: unknown) => { logged.push(String(line)); });
  const github = await startGitHub();
  t.after(() => github.stop());
  withToken(t, "github-token-for-the-test");

  const { result } = await withReplay(fixture({
    name: "github_comment",
    arguments: { owner: "acme", repo: "app", number: 7, body: "Could you share the steps to reproduce?" }
  }), () => main(github.url));

  assert.equal(result.content, "I asked for steps to reproduce on #7.");
  assert.deepEqual(logged, ["github_comment: approved", "I asked for steps to reproduce on #7."]);
  assert.deepEqual(github.received.map((request) => `${request.method} ${request.path}`), [
    "GET /repos/acme/app/issues?state=open&labels=bug&per_page=30&page=1",
    "POST /repos/acme/app/issues/7/comments"
  ]);
  assert.ok(github.received.every((request) => request.authorization === "Bearer github-token-for-the-test"));
  assert.deepEqual(github.received[1]?.body, { body: "Could you share the steps to reproduce?" });
  assert.equal(result.toolResults.find((call) => call.name === "github_comment")?.ok, true);
});

test("a write the handler refuses never reaches GitHub", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "log", (line: unknown) => { logged.push(String(line)); });
  const github = await startGitHub();
  t.after(() => github.stop());
  withToken(t, "github-token-for-the-refusal");

  const { result } = await withReplay(fixture({
    name: "github_create_issue",
    arguments: { owner: "acme", repo: "app", title: "Duplicate of #7" }
  }), () => main(github.url));

  assert.equal(logged[0], "github_create_issue: refused");
  assert.equal(result.toolResults.find((call) => call.name === "github_create_issue")?.ok, false);
  assert.deepEqual(github.received.map((request) => request.method), ["GET"]);
  assert.equal(github.received[0]?.authorization, "Bearer github-token-for-the-refusal");
});
