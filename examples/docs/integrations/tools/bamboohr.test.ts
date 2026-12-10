// The BambooHR agent: the model finds Ava in the directory, reads the requestable time-off types, asks for
// two days of Vacation for employee 123, approveTool approves it, and the request reaches BambooHR with the
// key in its Basic header and comes back as requested. A longer request is refused before any request
// leaves. BambooHR's answers are served by a stand-in fetch in BambooHR's own response format; the model's
// turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./bamboohr.ts";

// A plainly fake key for the fixture; the tools only pass it through.
const FIXTURE_KEY = "bamboohr-fixture-not-a-key";
const ENV = { BAMBOOHR_COMPANY_DOMAIN: "acme", BAMBOOHR_API_KEY: FIXTURE_KEY };

interface BambooCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const BAMBOO_REPLIES: Record<string, { status: number; json: unknown }> = {
  "GET /api/v1/employees": {
    status: 200,
    json: {
      data: [{ employeeId: "123", firstName: "Ava", lastName: "Stone", preferredName: null, jobTitleName: "Engineer", status: "active", photoUrl: "https://acme.bamboohr.com/photos/ava.png" }],
      meta: { total: 1 }
    }
  },
  "GET /api/v1/meta/time_off/types": {
    status: 200,
    json: { timeOffTypes: [{ id: "3", name: "Vacation", units: "days", color: "#3366cc" }], defaultHours: [] }
  },
  "POST /api/v1/time-off/requests": {
    status: 201,
    json: { id: "88", employeeId: "123", categoryId: "3", startDate: "2026-12-01", endDate: "2026-12-02", amount: 2, unit: "days", status: "requested", requestedAt: "2026-11-21T09:00:00Z" }
  }
};

/** Answer requests to acme.bamboohr.com from BAMBOO_REPLIES for the length of `run`; pass the rest on. */
async function withBamboo<T>(run: () => Promise<T>): Promise<{ result: T; calls: BambooCall[] }> {
  const calls: BambooCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "acme.bamboohr.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = BAMBOO_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(days: number) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "bamboohr_list_employees", arguments: { status: "active", firstName: "Ava" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "bamboohr_list_time_off_types", arguments: { requestableOnly: true } }] }),
    replyExchange(MODELS.openai, {
      id: "03",
      toolCalls: [{ id: "c3", name: "bamboohr_create_time_off_request", arguments: { employeeId: 123, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-02", amount: days } }]
    }),
    replyExchange(MODELS.openai, { id: "04", text: days <= 5 ? "Requested 2 days of Vacation for Ava; request 88 is requested." : "The request needs a person to approve it." })
  ];
}

test("the agent finds Ava, and the approved two-day Vacation request reaches BambooHR as requested", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(2) }, () => withBamboo(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Requested 2 days of Vacation for Ava; request 88 is requested.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/v1/employees", "GET /api/v1/meta/time_off/types", "POST /api/v1/time-off/requests"]);
  assert.equal(calls[0]!.headers.Authorization, `Basic ${Buffer.from(`${FIXTURE_KEY}:x`).toString("base64")}`);
  assert.equal(calls[0]!.url.searchParams.get("filter[status]"), "active");
  assert.equal(calls[0]!.url.searchParams.get("filter[firstName]"), "Ava");
  assert.equal(calls[1]!.url.searchParams.get("mode"), "request");
  assert.deepEqual(calls[2]!.body, { employeeId: 123, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-02", amount: 2 });
  assert.equal(calls[2]!.headers["Content-Type"], "application/json");

  const directory = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(directory.employees[0].firstName, "Ava");
  assert.equal(directory.employees[0].photoUrl, undefined, "the photo link is not shown to the model");
  const created = JSON.parse(requests[3]!.view.toolResults[2]!.output);
  assert.equal(created.status, "requested");
  assert.equal(created.id, "88");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: bamboohr_create_time_off_request (high) yes",
    "bamboohr_list_employees: ok",
    "bamboohr_list_time_off_types: ok",
    "bamboohr_create_time_off_request: ok",
    "answer: Requested 2 days of Vacation for Ava; request 88 is requested."
  ]);
});

test("a request over the limit is refused and never reaches BambooHR", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(9) }, () => withBamboo(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET"]);
  assert.equal(run.result.toolResults[2]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 4), [
    "approval: bamboohr_create_time_off_request (high) no",
    "bamboohr_list_employees: ok",
    "bamboohr_list_time_off_types: ok",
    "bamboohr_create_time_off_request: refused"
  ]);
});

test("the model is offered the seven BambooHR tools, and not the cancel tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(2) }, () => withBamboo(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("bamboohr_"));
  assert.equal(offered.length, 7);
  assert.ok(!offered.includes("bamboohr_cancel_time_off_request"));
});

test("without BAMBOOHR_API_KEY the example stops before building the tools", async () => {
  await assert.rejects(main({ BAMBOOHR_COMPANY_DOMAIN: "acme" }), /Set BAMBOOHR_COMPANY_DOMAIN/);
});
