// The Coda agent: the model lists a table's rows, asks to update one, approveTool approves it, and the PUT
// reaches Coda with the token in its header. A delete is not even offered. Coda's answers are served by a
// stand-in fetch in Coda's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./coda.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "coda-fixture-not-a-token";
const ENV = { CODA_API_TOKEN: FIXTURE_TOKEN };

interface CodaCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const ROWS_PATH = "/apis/v1/docs/DOC1/tables/grid-tasks/rows";

const CODA_REPLIES: Record<string, { status: number; body: unknown }> = {
  [`GET ${ROWS_PATH}`]: {
    status: 200,
    body: {
      items: [
        { id: "i-row1", type: "row", name: "Fix login", index: 1, updatedAt: "2026-11-02T10:00:00.000Z", values: { Task: "Fix login", Status: "Open" }, browserLink: "https://coda.io/d/_dDOC1" },
        { id: "i-row2", type: "row", name: "Write docs", index: 2, updatedAt: "2026-11-03T10:00:00.000Z", values: { Task: "Write docs", Status: "Open" }, browserLink: "https://coda.io/d/_dDOC1" }
      ]
    }
  },
  [`PUT ${ROWS_PATH}/i-row1`]: { status: 202, body: { requestId: "mutate:1", id: "i-row1" } }
};

/** Answer requests to coda.io from CODA_REPLIES for the length of `run`; pass the rest on. */
async function withCoda<T>(run: () => Promise<T>): Promise<{ result: T; calls: CodaCall[] }> {
  const calls: CodaCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "coda.io") return previous(input, init);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body });
    const reply = CODA_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    if (reply === undefined) return new Response(JSON.stringify({ statusCode: 404, statusMessage: "Not Found", message: "no such route" }), { status: 404 });
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(tool: "coda_update_row" | "coda_delete_row") {
  const target = { docId: "DOC1", tableIdOrName: "grid-tasks", rowIdOrName: "i-row1" };
  const arguments_ = tool === "coda_update_row" ? { ...target, cells: [{ column: "Status", value: "Done" }] } : target;
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "coda_list_rows", arguments: { docId: "DOC1", tableIdOrName: "grid-tasks" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: tool, arguments: arguments_ }] }),
    replyExchange(MODELS.openai, { id: "03", text: tool === "coda_update_row" ? "Set \"Fix login\" to Done." : "I could not do that." })
  ];
}

test("the agent lists the rows, and the approved update reaches Coda", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("coda_update_row") }, () => withCoda(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Set \"Fix login\" to Done.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET ${ROWS_PATH}`, `PUT ${ROWS_PATH}/i-row1`]);
  assert.equal(calls[0]!.url.searchParams.get("useColumnNames"), "true");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[1]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[1]!.body, { row: { cells: [{ column: "Status", value: "Done" }] } });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(listed.results.map((row: { name: string }) => row.name), ["Fix login", "Write docs"]);
  assert.equal(listed.results[0].browserLink, undefined, "fields outside the projection are not shown to the model");
  assert.equal(listed.truncated, false);
  const updated = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.deepEqual(updated, { requestId: "mutate:1", id: "i-row1" });
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token does not reach the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: coda_update_row (high) yes",
    "coda_list_rows: ok",
    "coda_update_row: ok",
    "answer: Set \"Fix login\" to Done."
  ]);
});

test("the delete tool is not offered, and a call to it does not reach Coda", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("coda_delete_row") }, () => withCoda(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.ok(!requests[0]!.view.tools.includes("coda_delete_row"));
});

test("the model is offered the six Coda tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("coda_update_row") }, () => withCoda(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("coda_")).length, 6);
});

test("without CODA_API_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set CODA_API_TOKEN/);
});
