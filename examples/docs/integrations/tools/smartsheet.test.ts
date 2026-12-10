// The Smartsheet agent: the model lists sheets, reads the Launch tracker columns, adds one row with Status
// "Blocked" and comments on it. approveTool approves both writes, and every request goes to
// https://api.smartsheet.com/2.0 with the token only in its Authorization header. A bulk add is refused
// before any request leaves. Smartsheet's answers come from a stand-in fetch in Smartsheet's own response
// format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./smartsheet.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "smartsheet-fixture-not-a-token";
const ENV = { SMARTSHEET_TOKEN: FIXTURE_TOKEN };

interface SmartsheetCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  "GET /2.0/sheets": {
    pageNumber: 1, pageSize: 25, totalPages: 1, totalCount: 1,
    data: [{ id: 1001, name: "Launch tracker", accessLevel: "OWNER", permalink: "https://app.smartsheet.com/sheets/fixture", owner: "owner@example.com" }]
  },
  "GET /2.0/sheets/1001/columns": {
    pageNumber: 1, pageSize: 25, totalPages: 1,
    data: [
      { id: 2001, index: 0, title: "Task", type: "TEXT_NUMBER", primary: true },
      { id: 2002, index: 1, title: "Status", type: "PICKLIST", options: ["Open", "Blocked", "Done"] }
    ]
  },
  "POST /2.0/sheets/1001/rows": { message: "SUCCESS", resultCode: 0, result: [{ id: 3010, rowNumber: 4, cells: [{ columnId: 2002, value: "Blocked" }] }] },
  "POST /2.0/sheets/1001/rows/3010/discussions": {
    message: "SUCCESS", resultCode: 0,
    result: { id: 5002, comments: [{ id: 6003, createdAt: "2026-01-02T00:00:00Z", text: "Legal review is pending." }] }
  }
};

/** Answer requests to api.smartsheet.com from REPLIES for the length of `run`; pass the rest on. */
async function withSmartsheet<T>(run: () => Promise<T>): Promise<{ result: T; calls: SmartsheetCall[] }> {
  const calls: SmartsheetCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.smartsheet.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ errorCode: 1006, message: "Not Found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function row(count: number) {
  return Array.from({ length: count }, () => ({ cells: [{ columnId: "2002", value: "Blocked" }] }));
}

function turns(rows: number) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "smartsheet_list_sheets", arguments: {} }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "smartsheet_list_columns", arguments: { sheetId: "1001" } }] }),
    replyExchange(MODELS.openai, { id: "03", toolCalls: [{ id: "c3", name: "smartsheet_add_rows", arguments: { sheetId: "1001", rows: row(rows) } }] }),
    replyExchange(MODELS.openai, { id: "04", toolCalls: [{ id: "c4", name: "smartsheet_add_comment", arguments: { sheetId: "1001", rowId: "3010", text: "Legal review is pending." } }] }),
    replyExchange(MODELS.openai, { id: "05", text: "Added row 4 as Blocked and commented on it." })
  ];
}

test("the agent adds a Blocked row and comments on it, each after approval", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(1) }, () => withSmartsheet(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added row 4 as Blocked and commented on it.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    "GET /2.0/sheets", "GET /2.0/sheets/1001/columns", "POST /2.0/sheets/1001/rows", "POST /2.0/sheets/1001/rows/3010/discussions"
  ]);
  for (const call of calls) {
    assert.equal(call.url.origin, "https://api.smartsheet.com");
    assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is not in the URL");
    assert.ok(!JSON.stringify(call.body ?? null).includes(FIXTURE_TOKEN), "the token is not in the body");
  }
  assert.deepEqual(calls[2]!.body, [{ toBottom: true, cells: [{ columnId: 2002, value: "Blocked" }] }]);
  assert.deepEqual(calls[3]!.body, { comment: { text: "Legal review is pending." } });

  const sheets = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(sheets.data[0].name, "Launch tracker");
  assert.equal(sheets.data[0].owner, undefined, "the owner email is not shown to the model");
  const added = JSON.parse(requests[3]!.view.toolResults[2]!.output);
  assert.deepEqual(added, { rows: [{ id: "3010", rowNumber: 4 }] });
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: smartsheet_add_rows (critical) yes",
    "approval: smartsheet_add_comment (critical) yes",
    "smartsheet_list_sheets: ok",
    "smartsheet_list_columns: ok",
    "smartsheet_add_rows: ok",
    "smartsheet_add_comment: ok",
    "answer: Added row 4 as Blocked and commented on it."
  ]);
});

test("adding two rows at once is refused and never reaches Smartsheet", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(2) }, () => withSmartsheet(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET", "POST"]);
  assert.equal(run.result.toolResults[2]!.ok, false);
  assert.ok(log.mock.calls.map((call) => call.arguments[0]).includes("approval: smartsheet_add_rows (critical) no"));
  assert.ok(log.mock.calls.map((call) => call.arguments[0]).includes("smartsheet_add_rows: refused"));
});

test("the model is offered every Smartsheet tool, the delete tool included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(1) }, () => withSmartsheet(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("smartsheet_"));
  assert.equal(names.length, 9);
  assert.ok(names.includes("smartsheet_delete_rows"));
});

test("without SMARTSHEET_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set SMARTSHEET_TOKEN/);
});
