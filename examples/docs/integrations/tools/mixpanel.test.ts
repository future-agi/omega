// The Mixpanel agent: the model reads a week of signups, approveTool approves the one event it records,
// and the import reaches Mixpanel with the service account in its header. A profile delete is refused
// before any request leaves. Mixpanel's answers are served by a stand-in fetch in Mixpanel's own
// response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./mixpanel.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const USERNAME = "fixture-sa-user";
const SECRET = "fixture-mixpanel-token";
const ENV = { MIXPANEL_PROJECT_ID: "1001", MIXPANEL_PROJECT_TOKEN: "fixture-project-token", MIXPANEL_SA_USERNAME: USERNAME, MIXPANEL_SA_SECRET: SECRET };
const BASIC = `Basic ${Buffer.from(`${USERNAME}:${SECRET}`).toString("base64")}`;

interface MixpanelCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const SEGMENTATION = {
  data: {
    series: ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"],
    values: { signup: { "2026-11-01": 10, "2026-11-02": 12, "2026-11-03": 15, "2026-11-04": 18, "2026-11-05": 21, "2026-11-06": 24, "2026-11-07": 30 } }
  },
  legend_size: 1,
  computed_at: "2026-11-08T00:00:00+00:00"
};
const EVENT = { event: "trend_reviewed", properties: { distinct_id: "analyst-1", time: 1794000000, $insert_id: "review-2026-11-07" } };

/** Answer requests to the Mixpanel hosts for the length of `run`; pass the rest on. */
async function withMixpanel<T>(run: () => Promise<T>): Promise<{ result: T; calls: MixpanelCall[] }> {
  const calls: MixpanelCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.host.endsWith("mixpanel.com")) return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: String(init?.body ?? "") });
    const json = url.pathname === "/api/query/segmentation" ? SEGMENTATION
      : url.pathname === "/import" ? { code: 200, status: "OK", num_records_imported: 1 }
        : undefined;
    return json === undefined
      ? new Response(JSON.stringify({ error: "not_found" }), { status: 404 })
      : new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(write: "import" | "delete") {
  const second = write === "import"
    ? { id: "c2", name: "mixpanel_import_events", arguments: { events: [EVENT] } }
    : { id: "c2", name: "mixpanel_delete_profile", arguments: { distinctId: "analyst-1" } };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "mixpanel_segmentation", arguments: { event: "signup", fromDate: "2026-11-01", toDate: "2026-11-07" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [second] }),
    replyExchange(MODELS.openai, { id: "03", text: "Signups rose every day, from 10 to 30." })
  ];
}

test("the agent reads the week, and the approved import reaches Mixpanel", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("import") }, () => withMixpanel(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Signups rose every day, from 10 to 30.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.host}${c.url.pathname}`), [
    "GET mixpanel.com/api/query/segmentation",
    "POST api.mixpanel.com/import"
  ]);
  assert.equal(calls[0]!.headers.Authorization, BASIC);
  assert.equal(calls[0]!.url.searchParams.get("project_id"), "1001");
  assert.equal(calls[0]!.url.searchParams.get("event"), "signup");
  assert.equal(calls[1]!.url.searchParams.get("strict"), "1");
  assert.deepEqual(JSON.parse(calls[1]!.body), [EVENT]);

  const segmentation = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(segmentation.segments[0].counts["2026-11-07"], 30);
  assert.equal(segmentation.computedAt, undefined, "vendor metadata is not shown to the model");
  const imported = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(imported.imported, 1);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(SECRET), "the secret never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: mixpanel_import_events (high) yes",
    "mixpanel_segmentation: ok",
    "mixpanel_import_events: ok",
    "answer: Signups rose every day, from 10 to 30."
  ]);
});

test("a profile delete is refused and never reaches Mixpanel", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("delete") }, () => withMixpanel(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: mixpanel_delete_profile (critical) no",
    "mixpanel_segmentation: ok",
    "mixpanel_delete_profile: refused"
  ]);
});

test("the model is offered every Mixpanel tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("import") }, () => withMixpanel(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("mixpanel_")).length, 7);
});

test("without the Mixpanel settings the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set MIXPANEL_PROJECT_ID/);
});
