// The Asana agent: the model reads a task, asks to complete it, approveTool approves, and the update
// reaches Asana with the token in its header. Any other change is refused before a request leaves.
// Asana's answers are served by a stand-in fetch in Asana's response format; the model's turns are
// replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./asana.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "fixture-asana-token";
const ENV = { ASANA_TOKEN: FIXTURE_TOKEN };
const TASK = "1200000000000001";

interface AsanaCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: { data?: Record<string, unknown> } | undefined;
}

const ASANA_REPLIES: Record<string, unknown> = {
  [`GET /api/1.0/tasks/${TASK}`]: {
    data: { gid: TASK, name: "Write the launch note", notes: "Draft and send.", completed: false, due_on: "2030-01-31", followers: [{ gid: "7", name: "Hidden" }] }
  },
  [`PUT /api/1.0/tasks/${TASK}`]: { data: { gid: TASK, name: "Write the launch note", completed: true, due_on: "2030-01-31" } }
};

/** Answer requests to app.asana.com from ASANA_REPLIES for the length of `run`; pass the rest on. */
async function withAsana<T>(run: () => Promise<T>): Promise<{ result: T; calls: AsanaCall[] }> {
  const calls: AsanaCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "app.asana.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as AsanaCall["body"]);
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = ASANA_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ errors: [{ message: "Not found" }] }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(change: Record<string, unknown>) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "asana_get_task", arguments: { taskGid: TASK } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "asana_update_task", arguments: { taskGid: TASK, ...change } }] }),
    replyExchange(MODELS.openai, { id: "03", text: change.completed === true && change.name === undefined ? "Marked the launch note complete." : "That change needs a person to approve it." })
  ];
}

test("the agent reads the task, and the approved completion reaches Asana", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns({ completed: true }) }, () => withAsana(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Marked the launch note complete.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /api/1.0/tasks/${TASK}`, `PUT /api/1.0/tasks/${TASK}`]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[1]!.body, { data: { completed: true } });

  const task = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(task.name, "Write the launch note");
  assert.equal(task.dueOn, "2030-01-31");
  assert.equal(task.followers, undefined, "fields outside the projection are not shown to the model");
  const updated = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(updated.completed, true);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: asana_update_task (high) yes",
    "asana_get_task: ok",
    "asana_update_task: ok",
    "answer: Marked the launch note complete."
  ]);
});

test("a change other than completing the task is refused and never reaches Asana", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns({ completed: true, name: "Renamed" }) }, () => withAsana(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: asana_update_task (high) no",
    "asana_get_task: ok",
    "asana_update_task: refused"
  ]);
});

test("the model is offered the Asana read, write and delete tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns({ completed: true }) }, () => withAsana(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("asana_"));
  assert.equal(offered.length, 10);
  assert.ok(offered.includes("asana_list_project_tasks"));
  assert.ok(offered.includes("asana_delete_task"));
});

test("without ASANA_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set ASANA_TOKEN/);
});
