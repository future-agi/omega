// The ClickUp agent: the model reads a task, asks to set its status, approveTool approves, and the update
// reaches ClickUp with the token in its header. Any other change is refused before a request leaves.
// ClickUp's answers are served by a stand-in fetch in ClickUp's response format; the model's turns are
// replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./clickup.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "fixture-clickup-token";
const ENV = { CLICKUP_TOKEN: FIXTURE_TOKEN };
const TASK = "86abc12de";

interface ClickUpCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown> | undefined;
}

const CLICKUP_REPLIES: Record<string, unknown> = {
  [`GET /api/v2/task/${TASK}`]: {
    id: TASK, name: "Write the launch note", text_content: "Draft and send.", status: { status: "open" }, due_date: "1900000000000", creator: { username: "Hidden" }
  },
  [`PUT /api/v2/task/${TASK}`]: { id: TASK, name: "Write the launch note", status: { status: "complete" }, due_date: "1900000000000" }
};

/** Answer requests to api.clickup.com from CLICKUP_REPLIES for the length of `run`; pass the rest on. */
async function withClickUp<T>(run: () => Promise<T>): Promise<{ result: T; calls: ClickUpCall[] }> {
  const calls: ClickUpCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.clickup.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as ClickUpCall["body"]);
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = CLICKUP_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ err: "Not found", ECODE: "ITEM_015" }), { status: 404 })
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
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "clickup_get_task", arguments: { taskId: TASK } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "clickup_update_task", arguments: { taskId: TASK, ...change } }] }),
    replyExchange(MODELS.openai, { id: "03", text: change.name === undefined ? "Marked the launch note complete." : "That change needs a person to approve it." })
  ];
}

test("the agent reads the task, and the approved status change reaches ClickUp", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns({ status: "complete" }) }, () => withClickUp(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Marked the launch note complete.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /api/v2/task/${TASK}`, `PUT /api/v2/task/${TASK}`]);
  // A personal token goes in Authorization as it is, with no Bearer prefix.
  assert.equal(calls[0]!.headers.Authorization, FIXTURE_TOKEN);
  assert.deepEqual(calls[1]!.body, { status: "complete" });

  const task = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(task.name, "Write the launch note");
  assert.equal(task.status, "open");
  assert.equal(task.creator, undefined, "fields outside the projection are not shown to the model");
  const updated = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(updated.status, "complete");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: clickup_update_task (high) yes",
    "clickup_get_task: ok",
    "clickup_update_task: ok",
    "answer: Marked the launch note complete."
  ]);
});

test("a change other than the status is refused and never reaches ClickUp", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns({ status: "complete", name: "Renamed" }) }, () => withClickUp(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: clickup_update_task (high) no",
    "clickup_get_task: ok",
    "clickup_update_task: refused"
  ]);
});

test("the model is offered the ClickUp read and write tools, and no delete", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns({ status: "complete" }) }, () => withClickUp(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("clickup_"));
  assert.equal(offered.length, 9);
  assert.ok(!offered.includes("clickup_delete_task"));
});

test("without CLICKUP_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set CLICKUP_TOKEN/);
});
