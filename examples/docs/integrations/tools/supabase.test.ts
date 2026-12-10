// The Supabase agent: the model reads the open tickets, asks to insert one, approveTool approves it, and the row
// reaches Supabase with the key in its headers. A delete is refused before any request leaves. Supabase's answers
// are served by a stand-in fetch in PostgREST's own response format; the model's turns are replayed in OpenAI's
// wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./supabase.ts";

// Plainly fake values for the fixture; the tools only pass the key through.
const FIXTURE_KEY = "supabase-fixture-not-a-key";
const ENV = { SUPABASE_URL: "https://fixtureproject.supabase.co", SUPABASE_KEY: FIXTURE_KEY };

interface SupabaseCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const SUPABASE_REPLIES: Record<string, unknown> = {
  "GET /rest/v1/tickets": [{ id: 11, title: "reset password", status: "open" }, { id: 12, title: "invoice question", status: "open" }],
  "POST /rest/v1/tickets": [{ id: 13, title: "renewal quote for Ada", status: "open" }]
};

/** Answer requests to fixtureproject.supabase.co from SUPABASE_REPLIES for the length of `run`; pass the rest on. */
async function withSupabase<T>(run: () => Promise<T>): Promise<{ result: T; calls: SupabaseCall[] }> {
  const calls: SupabaseCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "fixtureproject.supabase.co") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = SUPABASE_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ code: "PGRST205", message: "not found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(write: "insert" | "delete") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "supabase_select", arguments: { table: "tickets", columns: ["id", "title", "status"], filters: [{ column: "status", operator: "eq", value: "open" }] } }] }),
    write === "insert"
      ? replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "supabase_insert", arguments: { table: "tickets", rows: [{ title: "renewal quote for Ada", status: "open" }] } }] })
      : replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "supabase_delete", arguments: { table: "tickets", filters: [{ column: "id", operator: "eq", value: 11 }] } }] }),
    replyExchange(MODELS.openai, { id: "03", text: write === "insert" ? "Added the ticket." : "Deleting a ticket needs a person to approve it." })
  ];
}

test("the agent reads the open tickets, and the approved insert reaches Supabase", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("insert") }, () => withSupabase(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the ticket.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /rest/v1/tickets", "POST /rest/v1/tickets"]);
  assert.equal(calls[0]!.headers.apikey, FIXTURE_KEY);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_KEY}`);
  assert.equal(calls[0]!.url.searchParams.get("status"), "eq.open");
  assert.equal(calls[0]!.url.searchParams.get("select"), "id,title,status");
  assert.deepEqual(calls[1]!.body, [{ title: "renewal quote for Ada", status: "open" }]);

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.rows[0].title, "reset password");
  assert.equal(found.truncated, false);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: supabase_insert (high) yes",
    "supabase_select: ok",
    "supabase_insert: ok",
    "answer: Added the ticket."
  ]);
});

test("a delete is refused and never reaches Supabase", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("delete") }, () => withSupabase(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: supabase_delete (critical) no",
    "supabase_select: ok",
    "supabase_delete: refused"
  ]);
});

test("the model is offered the Supabase tools, the delete tool included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("insert") }, () => withSupabase(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("supabase_"));
  assert.equal(offered.length, 8);
  assert.ok(offered.includes("supabase_delete"));
  assert.ok(!offered.includes("supabase_rpc_read"));
});

test("without SUPABASE_URL and SUPABASE_KEY the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set SUPABASE_URL/);
});
