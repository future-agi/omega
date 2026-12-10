// The ServiceNow agent: the model searches the open priority-1 incidents of one group, asks for a work note
// on the first, approveTool approves it, and the note reaches ServiceNow with the token in its header. A
// customer-visible comment is refused before any request leaves. ServiceNow's answers are served by a
// stand-in fetch in ServiceNow's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./servicenow.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "servicenow-fixture-not-a-token";
const ENV = { SERVICENOW_INSTANCE: "acme", SERVICENOW_ACCESS_TOKEN: FIXTURE_TOKEN };
const SYS_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

interface ServiceNowCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  "GET /api/now/table/incident": {
    result: [{
      number: "INC0010001", sys_id: SYS_ID, short_description: "Printer on fire", state: "2", priority: "1",
      "assignment_group.name": "Service Desk", opened_at: "2026-11-01 09:00:00", caller_id: "internal-caller-ref"
    }]
  },
  [`PATCH /api/now/table/incident/${SYS_ID}`]: { result: { number: "INC0010001", sys_id: SYS_ID, short_description: "Printer on fire", state: "2" } }
};

/** Answer requests to acme.service-now.com from REPLIES for the length of `run`; pass the rest on. */
async function withServiceNow<T>(run: () => Promise<T>): Promise<{ result: T; calls: ServiceNowCall[] }> {
  const calls: ServiceNowCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "acme.service-now.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ error: { message: "No Record found" }, status: "failure" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(tool: "servicenow_add_work_note" | "servicenow_add_comment") {
  const text = "We are investigating.";
  const args = tool === "servicenow_add_work_note"
    ? { table: "incident", sysId: SYS_ID, note: text }
    : { table: "incident", sysId: SYS_ID, comment: text };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "servicenow_search_incidents", arguments: { active: true, priority: 1, assignmentGroup: "Service Desk" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: tool, arguments: args }] }),
    replyExchange(MODELS.openai, { id: "03", text: tool === "servicenow_add_work_note" ? "Added a work note to INC0010001." : "The comment needs a person to approve it." })
  ];
}

test("the agent searches the priority-1 incidents, and the approved work note reaches ServiceNow", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("servicenow_add_work_note") }, () => withServiceNow(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added a work note to INC0010001.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/now/table/incident", `PATCH /api/now/table/incident/${SYS_ID}`]);
  const query = calls[0]!.url.searchParams.get("sysparm_query")!;
  for (const clause of ["active=true", "priority=1", "assignment_group.name=Service Desk"]) assert.ok(query.includes(clause), clause);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[1]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[1]!.body, { work_notes: "We are investigating." });

  const search = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(search.records[0].number, "INC0010001");
  assert.equal(search.records[0].assignmentGroup, "Service Desk");
  assert.equal(search.records[0].callerId, undefined, "fields the tool does not project are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: servicenow_add_work_note (high) yes",
    "servicenow_search_incidents: ok",
    "servicenow_add_work_note: ok",
    "answer: Added a work note to INC0010001."
  ]);
});

test("a customer-visible comment is refused and never reaches ServiceNow", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("servicenow_add_comment") }, () => withServiceNow(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: servicenow_add_comment (critical) no",
    "servicenow_search_incidents: ok",
    "servicenow_add_comment: refused"
  ]);
});

test("the model is offered every ServiceNow tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("servicenow_add_work_note") }, () => withServiceNow(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("servicenow_")).length, 8);
});

test("without SERVICENOW_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({ SERVICENOW_INSTANCE: "acme" }), /Set SERVICENOW_INSTANCE/);
});
