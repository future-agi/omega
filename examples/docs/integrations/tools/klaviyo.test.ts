// The Klaviyo agent: the model finds the profile by email, asks to subscribe it to a list, approveTool
// approves the small subscription, and the request reaches Klaviyo with the key in its header. A subscription
// of more than ten addresses is refused before any request leaves. Klaviyo's answers are served by a
// stand-in fetch in Klaviyo's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./klaviyo.ts";

// A plainly fake key for the fixture; the tools only pass it through.
const FIXTURE_KEY = "klaviyo-fixture-not-a-key";
const ENV = { KLAVIYO_PRIVATE_KEY: FIXTURE_KEY };

interface KlaviyoCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** Answer requests to a.klaviyo.com for the length of `run`; pass the rest on. */
async function withKlaviyo<T>(run: () => Promise<T>): Promise<{ result: T; calls: KlaviyoCall[] }> {
  const calls: KlaviyoCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "a.klaviyo.com") return previous(input, init);
    const method = init?.method ?? "GET";
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method, url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (method === "GET" && url.pathname === "/api/profiles") {
      return new Response(JSON.stringify({
        data: [{ type: "profile", id: "01HADA", attributes: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", properties: { plan: "internal" } } }],
        links: { self: url.href }
      }), { status: 200, headers: { "content-type": "application/vnd.api+json" } });
    }
    if (method === "POST" && url.pathname === "/api/profile-subscription-bulk-create-jobs") return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ errors: [{ code: "not_found" }] }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(emails: string[]) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "klaviyo_find_profiles", arguments: { email: "ada@example.com" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "klaviyo_subscribe_to_list", arguments: { listId: "L1001", emails } }] }),
    replyExchange(MODELS.openai, { id: "03", text: emails.length <= 10 ? "Subscribed ada@example.com to L1001." : "The subscription needs a person to approve it." })
  ];
}

test("the agent finds the profile, and the approved subscription reaches Klaviyo", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(["ada@example.com"]) }, () => withKlaviyo(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Subscribed ada@example.com to L1001.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/profiles", "POST /api/profile-subscription-bulk-create-jobs"]);
  assert.equal(calls[0]!.url.searchParams.get("filter"), 'equals(email,"ada@example.com")');
  assert.equal(calls[0]!.headers.Authorization, `Klaviyo-API-Key ${FIXTURE_KEY}`);
  assert.match(calls[0]!.headers.revision!, /^\d{4}-\d{2}-\d{2}$/);
  const job = calls[1]!.body as { data: { relationships: { list: { data: { id: string } } } } };
  assert.equal(job.data.relationships.list.data.id, "L1001");

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.data[0].id, "01HADA");
  assert.equal(found.data[0].email, undefined, "contact details are not shown unless asked for");
  assert.ok(!JSON.stringify(found).includes("internal"), "custom properties are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: klaviyo_subscribe_to_list (high) yes",
    "klaviyo_find_profiles: ok",
    "klaviyo_subscribe_to_list: ok",
    "answer: Subscribed ada@example.com to L1001."
  ]);
});

test("a subscription of more than ten addresses is refused and never reaches Klaviyo", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const many = Array.from({ length: 11 }, (_, i) => `person${i}@example.com`);
  const { result: run } = await withReplay({ exchanges: turns(many) }, () => withKlaviyo(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: klaviyo_subscribe_to_list (high) no",
    "klaviyo_find_profiles: ok",
    "klaviyo_subscribe_to_list: refused"
  ]);
});

test("the model is offered the Klaviyo tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(["ada@example.com"]) }, () => withKlaviyo(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("klaviyo_"));
  assert.equal(offered.length, 8);
  assert.ok(!offered.includes("klaviyo_delete_profile"));
});

test("without KLAVIYO_PRIVATE_KEY the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set KLAVIYO_PRIVATE_KEY/);
});

test("the example imports the Klaviyo tools from @omega/core", () => {
  const source = readFileSync(new URL("./klaviyo.ts", import.meta.url), "utf8");
  assert.ok(source.includes('import { createKlaviyoTools, runAgent } from "@omega/core";'));
  assert.ok(!source.includes("packages/core/dist"), "no repo-internal import path");
});
