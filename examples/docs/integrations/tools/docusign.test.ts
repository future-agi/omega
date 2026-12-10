// The DocuSign agent: the model creates a draft envelope from a template, then sends it, and approveTool
// approves both. A void request is refused before any request leaves. DocuSign's answers are served by a
// stand-in fetch in DocuSign's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./docusign.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_TOKEN = "docusign-fixture-not-a-token";
const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const ENV = { DOCUSIGN_ACCESS_TOKEN: FIXTURE_TOKEN, DOCUSIGN_BASE_URI: "https://demo.docusign.net", DOCUSIGN_ACCOUNT_ID: ACCOUNT };
const API = `/restapi/v2.1/accounts/${ACCOUNT}`;

interface DocuSignCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  [`POST ${API}/envelopes`]: { envelopeId: "env-1001", status: "created", statusDateTime: "2026-01-02T00:00:00Z", uri: "/envelopes/env-1001" },
  [`PUT ${API}/envelopes/env-1001`]: { envelopeId: "env-1001" }
};

/** Answer requests to demo.docusign.net from REPLIES for the length of `run`; pass the rest on. */
async function withDocuSign<T>(run: () => Promise<T>): Promise<{ result: T; calls: DocuSignCall[] }> {
  const calls: DocuSignCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "demo.docusign.net") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ errorCode: "ENVELOPE_DOES_NOT_EXIST", message: "not found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

const ROLES = [{ roleName: "Signer", name: "Ada Lovelace", email: "ada@example.com" }];

function turns(second: { name: string; arguments: Record<string, unknown> }, answer: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "docusign_create_envelope_from_template", arguments: { templateId: "nda-template", emailSubject: "Please sign the NDA", roles: ROLES } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", ...second }] }),
    replyExchange(MODELS.openai, { id: "03", text: answer })
  ];
}

test("the agent drafts the envelope and the approved send reaches DocuSign", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = turns({ name: "docusign_send_envelope", arguments: { envelopeId: "env-1001" } }, "Drafted and sent env-1001 to Ada.");
  const { result: run, requests } = await withReplay({ exchanges }, () => withDocuSign(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Drafted and sent env-1001 to Ada.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`POST ${API}/envelopes`, `PUT ${API}/envelopes/env-1001`]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[0]!.body, { templateId: "nda-template", emailSubject: "Please sign the NDA", status: "created", templateRoles: ROLES });
  assert.deepEqual(calls[1]!.body, { status: "sent" });
  const created = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(created.envelopeId, "env-1001");
  assert.equal(created.uri, undefined, "vendor links are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: docusign_create_envelope_from_template (high) yes",
    "approval: docusign_send_envelope (critical) yes",
    "docusign_create_envelope_from_template: ok",
    "docusign_send_envelope: ok",
    "answer: Drafted and sent env-1001 to Ada."
  ]);
});

test("a void request is refused and never reaches DocuSign", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = turns({ name: "docusign_void_envelope", arguments: { envelopeId: "env-1001", reason: "changed my mind" } }, "Voiding needs a person.");
  const { result: run } = await withReplay({ exchanges }, () => withDocuSign(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["POST"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 4), [
    "approval: docusign_create_envelope_from_template (high) yes",
    "approval: docusign_void_envelope (critical) no",
    "docusign_create_envelope_from_template: ok",
    "docusign_void_envelope: refused"
  ]);
});

test("the model is offered every DocuSign tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = turns({ name: "docusign_send_envelope", arguments: { envelopeId: "env-1001" } }, "Done.");
  const { requests } = await withReplay({ exchanges }, () => withDocuSign(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("docusign_")).length, 7);
});

test("without its settings the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set DOCUSIGN_ACCESS_TOKEN/);
});
