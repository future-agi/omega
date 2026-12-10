// A team on several providers: triage on Groq hands off to billing on Anthropic, which recalls the
// customer's note from memory, looks the invoice up and refunds through an approval policy; a case
// note on OpenAI is stored for the next conversation; one spend ledger prices all five calls. Each
// request goes to its own vendor with only its own key. Wire replay: no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_KEY_ENV, MODELS } from "../../../_shared/models.ts";
import { markTestFetch, withReplay } from "@omega/core/testing";
import { BILLING_ANSWER, deskExchanges, HANDOFF_REASON, NOTE, QUESTION } from "./desk-replies.ts";
import { main as printOutput, runDesk, wireSummary } from "./mixed-provider-desk-output.ts";
import { createDesk, deskModels, main, refundPolicy } from "./mixed-provider-desk.ts";

const SEEDED = "Ada asked that any refund for an invoice goes back to her original card.";

test("triage on Groq hands off to billing on Anthropic, which is shown Ada's note and refunds", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await runDesk();
  assert.deepEqual(result.answer.metadata?.handoffChain, ["triage", "billing"]);
  assert.equal(result.answer.content, BILLING_ANSWER);
  assert.deepEqual(result.answer.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["lookup_invoice", true, { invoiceId: "INV-7", charges: [19, 19] }],
    ["issue_refund", true, { invoiceId: "INV-7", refunded: 19 }]
  ]);
  assert.deepEqual(result.answer.memoriesRecalled?.map((record) => record.content), [SEEDED]);
  assert.deepEqual(requests.map((request) => request.view.wire), [
    "chat-completions", "anthropic-messages", "anthropic-messages", "anthropic-messages", "responses"
  ]);
  assert.equal(requests[0]!.view.system.includes(SEEDED), false, "triage has no memory policy");
  for (const billing of requests.slice(1, 4)) assert.ok(billing.view.system.includes(SEEDED), "billing sees the note");
  assert.ok(requests[1]!.view.messages.some((message) => message.text.includes(HANDOFF_REASON)));
});

test("each vendor gets only its own key, even with every key set at once", async () => {
  const keys = { groq: "gsk-placeholder", anthropic: "sk-ant-placeholder", openai: "sk-openai-placeholder" };
  const names = ["OMEGA_LIVE_MODEL", ...Object.keys(keys).map((vendor) => MODEL_KEY_ENV[vendor as keyof typeof keys])];
  const saved = names.map((name) => [name, process.env[name]] as const);
  delete process.env.OMEGA_LIVE_MODEL;
  for (const [vendor, key] of Object.entries(keys)) process.env[MODEL_KEY_ENV[vendor as keyof typeof keys]] = key;
  const sent: { url: string; secret: string }[] = [];
  try {
    await withReplay({ exchanges: deskExchanges() }, () => {
      const replay = globalThis.fetch;
      globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        sent.push({ url: String(input), secret: headers.get("authorization") ?? headers.get("x-api-key") ?? "" });
        return replay(input, init);
      }) as typeof fetch);
      return main();
    });
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  const expected = (url: string) =>
    url.includes("groq") ? `Bearer ${keys.groq}` : url.includes("anthropic") ? keys.anthropic : `Bearer ${keys.openai}`;
  assert.equal(sent.length, 5);
  for (const request of sent) assert.equal(request.secret, expected(request.url), request.url);
});

test("the refund policy refuses a refund that is not a duplicate, and the refused call never runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await runDesk({ amount: 240 });
  const refund = result.answer.toolResults.find((call) => call.name === "issue_refund");
  assert.equal(refund?.ok, false);
  assert.match(String(refund?.error), /A manager reviews refunds that are not duplicates\./);
  // The result is the refusal, not the tool's { invoiceId, refunded }: the tool body never ran.
  assert.deepEqual(refund?.content, { approval: "rejected", reason: "A manager reviews refunds that are not duplicates." });
});

test("the refund policy approves only a charge the invoice has more than once", async () => {
  const decide = (invoiceId: string, amount: number) =>
    refundPolicy({ arguments: { invoiceId, amount } } as unknown as Parameters<typeof refundPolicy>[0], {} as never);
  assert.equal((await decide("INV-7", 19)).approved, true, "INV-7 was charged $19 twice");
  assert.equal((await decide("INV-7", 240)).approved, false, "no $240 charge on INV-7");
  assert.equal((await decide("INV-8", 240)).approved, false, "INV-8 has one $240 charge: not a duplicate");
  assert.equal((await decide("INV-404", 19)).approved, false, "an unknown invoice has no charges");
});

test("the case note is kept for the next conversation, next to the note that was there", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await runDesk();
  assert.equal(result.note.content, NOTE);
  const notes = await result.memory.list("user");
  assert.deepEqual(notes.map((record) => [record.ownerId, record.content]), [["ada", SEEDED], ["ada", NOTE]]);
});

test("one ledger prices all five calls on three vendors; the budget covers every role", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await runDesk();
  // Five calls of 50 input and 10 output tokens at the placeholder $5 and $20 per million.
  assert.deepEqual(result.spent, { inputTokens: 250, outputTokens: 50, totalTokens: 300, usd: 0.00225 });
});

test("OMEGA_LIVE_MODEL=<vendor>:<model> puts every role on that one model", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(deskModels({}), { triage: MODELS.groq, billing: MODELS.anthropic, notes: MODELS.openai });
  assert.deepEqual(deskModels({ OMEGA_LIVE_MODEL: MODELS.openai }), {
    triage: MODELS.openai, billing: MODELS.openai, notes: MODELS.openai
  });
  const { result, requests } = await runDesk({ liveModel: MODELS.openai });
  assert.equal(result.answer.content, BILLING_ANSWER);
  assert.deepEqual(new Set(requests.map((request) => request.url)), new Set(["https://api.openai.com/v1/responses"]));
  const { app } = createDesk(deskModels({ OMEGA_LIVE_MODEL: MODELS.openai }));
  assert.ok(app, "one provider serves all three roles");
});

test("the output script prints what the page shows", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await printOutput();
  assert.deepEqual(lines, [
    "route: triage on groq:openai/gpt-oss-120b -> billing on anthropic:claude-sonnet-4-6",
    `  recalled: ${SEEDED}`,
    '  lookup_invoice: {"invoiceId":"INV-7","charges":[19,19]}',
    '  issue_refund: {"invoiceId":"INV-7","refunded":19}',
    `  billing: ${BILLING_ANSWER}`,
    `note on openai:gpt-4o-mini: ${NOTE}`,
    "memory for ada: 2 notes",
    "one ledger: 300 tokens, $0.002250 of $0.05",
    "wire:",
    "  1 call to https://api.groq.com/openai/v1/chat/completions, key in authorization",
    "  3 calls to https://api.anthropic.com/v1/messages, key in x-api-key",
    "  1 call to https://api.openai.com/v1/responses, key in authorization"
  ]);
  assert.equal(wireSummary([]).length, 0);
  assert.ok(QUESTION.includes("INV-7"));
});
