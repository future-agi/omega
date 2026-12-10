// The Docs and Tasks agent: the model reads a document, asks to create a task, and approveTool approves it; the
// task reaches Google Tasks with the token in its header. A document edit is refused before any request leaves,
// because the example's Docs tools are read-only. Google's answers are served by a stand-in fetch in Google's own
// response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./google-docs-tasks.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "google-fixture-not-a-token";
const ENV = { GOOGLE_ACCESS_TOKEN: FIXTURE_TOKEN };
const DOCUMENT_ID = "1AbCdEfGhIjKl";

interface GoogleCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  [`GET docs.googleapis.com /v1/documents/${DOCUMENT_ID}`]: {
    documentId: DOCUMENT_ID, title: "Sync notes", revisionId: "rev-7",
    body: { content: [{ paragraph: { elements: [{ textRun: { content: "Send the budget to Ada by Friday.\n" } }] } }] }
  },
  "POST tasks.googleapis.com /tasks/v1/lists/@default/tasks": { id: "task-1", title: "Send the budget to Ada", status: "needsAction", etag: "hidden" }
};

/** Answer requests to the Google APIs from REPLIES for the length of `run`; pass the rest on. */
async function withGoogle<T>(run: () => Promise<T>): Promise<{ result: T; calls: GoogleCall[] }> {
  const calls: GoogleCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.host.endsWith(".googleapis.com")) return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.host} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND" } }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(secondTool: "gtasks_create_task" | "gdocs_append_text") {
  const args = secondTool === "gtasks_create_task"
    ? { tasklistId: "@default", title: "Send the budget to Ada", due: "2024-05-03T00:00:00Z" }
    : { documentId: DOCUMENT_ID, text: "Done." };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "gdocs_get_document", arguments: { documentId: DOCUMENT_ID } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: secondTool, arguments: args }] }),
    replyExchange(MODELS.openai, { id: "03", text: secondTool === "gtasks_create_task" ? "Added the task." : "I could not change the document." })
  ];
}

test("the agent reads the document, and the approved task reaches Google Tasks", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("gtasks_create_task") }, () => withGoogle(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the task.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.host} ${c.url.pathname}`), [
    `GET docs.googleapis.com /v1/documents/${DOCUMENT_ID}`, "POST tasks.googleapis.com /tasks/v1/lists/@default/tasks"
  ]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.deepEqual(calls[1]!.body, { title: "Send the budget to Ada", due: "2024-05-03T00:00:00Z" });

  const doc = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(doc, { documentId: DOCUMENT_ID, title: "Sync notes", revisionId: "rev-7", text: "Send the budget to Ada by Friday.\n", truncated: false });
  const task = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(task.etag, undefined, "fields outside the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: gtasks_create_task (high) yes",
    "gdocs_get_document: ok",
    "gtasks_create_task: ok",
    "answer: Added the task."
  ]);
});

test("a document edit is not offered: the Docs tools are read-only here", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("gdocs_append_text") }, () => withGoogle(() => main(ENV)));
  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("gdocs_") || name.startsWith("gtasks_")).sort();
  assert.deepEqual(names, ["gdocs_get_document", "gtasks_create_task", "gtasks_delete_task", "gtasks_list_tasklists", "gtasks_list_tasks", "gtasks_update_task"]);
});

test("without GOOGLE_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set GOOGLE_ACCESS_TOKEN/);
});
