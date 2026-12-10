// The GitLab agent: the model lists the open issues labeled bug, then asks to comment on the oldest one.
// approveTool approves the comment, and it reaches GitLab with the token in its header. A delete is never
// offered, and a write the policy refuses never reaches GitLab. GitLab's answers are served by a stand-in
// fetch in GitLab's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./gitlab.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "gitlab-fixture-not-a-token";
const ENV = { GITLAB_TOKEN: FIXTURE_TOKEN };

interface GitLabCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const ISSUES = [
  { iid: 12, title: "Crash on start", state: "opened", labels: ["bug"], author: { username: "ada", email: "ada@example.com" }, created_at: "2026-03-01T00:00:00Z", web_url: "https://gitlab.com/acme/app/-/issues/12" },
  { iid: 9, title: "Slow search", state: "opened", labels: ["bug"], author: { username: "grace" }, created_at: "2026-02-01T00:00:00Z", web_url: "https://gitlab.com/acme/app/-/issues/9" }
];

/** Answer requests to gitlab.com for the length of `run`; pass the rest on. */
async function withGitLab<T>(run: () => Promise<T>): Promise<{ result: T; calls: GitLabCall[] }> {
  const calls: GitLabCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "gitlab.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (method === "GET" && url.pathname === "/api/v4/projects/acme%2Fapp/issues") {
      return new Response(JSON.stringify(ISSUES), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "POST" && url.pathname === "/api/v4/projects/acme%2Fapp/issues/9/notes") {
      return new Response(JSON.stringify({ id: 501, body: "Could you share steps to reproduce?", author: { username: "triage-bot" }, system: false }), { status: 201, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ message: "404 Not Found" }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(writeTool: string) {
  const write = writeTool === "gitlab_comment_issue"
    ? { projectId: "acme/app", issueIid: 9, body: "Could you share steps to reproduce?" }
    : { projectId: "acme/app", issueIid: 9 };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "gitlab_list_issues", arguments: { projectId: "acme/app", state: "opened", labels: ["bug"] } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: writeTool, arguments: write }] }),
    replyExchange(MODELS.openai, { id: "03", text: writeTool === "gitlab_comment_issue" ? "Asked the reporter of issue 9 for a reproduction." : "That needs a person." })
  ];
}

test("the agent lists the bug issues and the approved comment reaches GitLab", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("gitlab_comment_issue") }, () => withGitLab(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Asked the reporter of issue 9 for a reproduction.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/v4/projects/acme%2Fapp/issues", "POST /api/v4/projects/acme%2Fapp/issues/9/notes"]);
  assert.equal(calls[0]!.headers["PRIVATE-TOKEN"], FIXTURE_TOKEN);
  assert.equal(calls[0]!.url.searchParams.get("labels"), "bug");
  assert.equal(calls[0]!.url.searchParams.get("state"), "opened");
  assert.deepEqual(calls[1]!.body, { body: "Could you share steps to reproduce?" });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(listed.items[1].iid, 9);
  assert.equal(listed.items[0].author, "ada");
  assert.ok(!JSON.stringify(listed).includes("ada@example.com"), "the reporter's email is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: gitlab_comment_issue (high) yes",
    "gitlab_list_issues: ok",
    "gitlab_comment_issue: ok",
    "answer: Asked the reporter of issue 9 for a reproduction."
  ]);
});

test("a write the policy refuses never reaches GitLab", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("gitlab_close_issue") }, () => withGitLab(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: gitlab_close_issue (high) no",
    "gitlab_list_issues: ok",
    "gitlab_close_issue: refused"
  ]);
});

test("the model is offered ten GitLab tools and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("gitlab_comment_issue") }, () => withGitLab(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("gitlab_"));
  assert.equal(offered.length, 10);
  assert.ok(!offered.includes("gitlab_delete_issue"));
});

test("without GITLAB_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set GITLAB_TOKEN/);
});
