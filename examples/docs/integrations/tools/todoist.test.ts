// The Todoist agent: the model lists today's tasks with a filter, asks to complete one, approveTool
// approves it, and the close request reaches Todoist with the token in its header. The delete tool is
// offered, and the approval policy refuses it. Todoist's answers are served by a stand-in fetch in Todoist's own response format; the
// model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./todoist.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "todoist-fixture-not-a-token";
const ENV = { TODOIST_API_TOKEN: FIXTURE_TOKEN };

interface TodoistCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
}

const TODOIST_REPLIES: Record<string, { status: number; body: unknown }> = {
  "GET /api/v1/tasks/filter": {
    status: 200,
    body: {
      results: [
        { id: "1001", content: "Pay rent", project_id: "2001", priority: 3, labels: ["home"], due: { date: "2026-11-20", string: "today" }, user_id: "u9" },
        { id: "1002", content: "Water plants", project_id: "2001", priority: 1, labels: [], due: { date: "2026-11-20", string: "today" }, user_id: "u9" }
      ],
      next_cursor: null
    }
  },
  "POST /api/v1/tasks/1001/close": { status: 204, body: undefined }
};

/** Answer requests to api.todoist.com from TODOIST_REPLIES for the length of `run`; pass the rest on. */
async function withTodoist<T>(run: () => Promise<T>): Promise<{ result: T; calls: TodoistCall[] }> {
  const calls: TodoistCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.todoist.com") return previous(input, init);
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) } });
    const reply = TODOIST_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    if (reply === undefined) return new Response(JSON.stringify({ error: "not found", error_code: 478, http_code: 404 }), { status: 404 });
    return reply.body === undefined
      ? new Response(null, { status: reply.status })
      : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(tool: "todoist_complete_task" | "todoist_delete_task") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "todoist_list_tasks", arguments: { filter: "today" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: tool, arguments: { taskId: "1001" } }] }),
    replyExchange(MODELS.openai, { id: "03", text: tool === "todoist_complete_task" ? "Marked \"Pay rent\" as done." : "I could not do that." })
  ];
}

test("the agent lists today's tasks, and the approved completion reaches Todoist", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("todoist_complete_task") }, () => withTodoist(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Marked \"Pay rent\" as done.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/v1/tasks/filter", "POST /api/v1/tasks/1001/close"]);
  assert.equal(calls[0]!.url.searchParams.get("query"), "today");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[1]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(listed.results.map((task: { content: string }) => task.content), ["Pay rent", "Water plants"]);
  assert.equal(listed.results[0].userId, undefined, "fields outside the projection are not shown to the model");
  assert.equal(listed.truncated, false);
  const completed = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.deepEqual(completed, { taskId: "1001", completed: true });
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: todoist_complete_task (high) yes",
    "todoist_list_tasks: ok",
    "todoist_complete_task: ok",
    "answer: Marked \"Pay rent\" as done."
  ]);
});

test("the delete tool is offered, approveTool refuses it at risk critical, and it does not reach Todoist", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("todoist_delete_task") }, () => withTodoist(() => main(ENV)));

  assert.ok(requests[0]!.view.tools.includes("todoist_delete_task"));
  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.equal(log.mock.calls[0]!.arguments[0], "approval: todoist_delete_task (critical) no");
});

test("the model is offered the nine Todoist tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("todoist_complete_task") }, () => withTodoist(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("todoist_")).length, 9);
});

test("without TODOIST_API_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set TODOIST_API_TOKEN/);
});
