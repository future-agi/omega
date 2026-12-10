// Omega memory as Messages API tools, against Anthropic's wire format with no key and no network:
// Claude's tool_use runs for the signed-in user only, and the tool result carries that user's fact.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { chat, main } from "./anthropic-tools.ts";
import { memoryTools } from "./memory-tools.ts";

const MODEL = MODELS.anthropic;
const ANSWER = "Send them to billing@ana-studio.example.";

function withKey(t: { after(fn: () => void): void }) {
  process.env.ANTHROPIC_API_KEY = "placeholder-key";
  t.after(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });
}

test("Claude calls recall, and the signed-in user's fact goes back as the tool result", async (t) => {
  withKey(t);
  t.mock.method(console, "log", () => {});
  const recall = { id: "toolu_01", name: "recall", arguments: { question: "where invoices go" } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [recall] }, {
      model: "claude-sonnet-4-6",
      tools: ["remember", "recall"],
      userIncludes: ["Where should my invoices go?"]
    }),
    replyExchange(MODEL, { id: "02", text: ANSWER }, {
      toolResultIncludes: ["billing@ana-studio.example"]
    })
  ];
  const { result, requests } = await withReplay({ exchanges }, () => main());
  assert.equal(result, ANSWER);
  assert.equal(requests[0]!.headers["anthropic-version"], "2023-06-01");
  assert.equal(requests[0]!.headers["x-api-key"], "<redacted>");
  assert.deepEqual(requests[1]!.view.toolResults, [
    { callId: "toolu_01", output: '["Ana wants invoices sent to billing@ana-studio.example."]' }
  ]);
  // The tools take no user id: the model cannot name whose memory it reads.
  const tools = requests[0]!.body.tools as { input_schema: { properties: object } }[];
  assert.deepEqual(tools.map((tool) => Object.keys(tool.input_schema.properties)), [["fact"], ["question"]]);
});

test("another signed-in user recalls nothing, whatever Claude asks for", async (t) => {
  withKey(t);
  const store = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
  await memoryTools(store, "ana").remember("Ana wants invoices sent to billing@ana-studio.example.");
  const recall = { id: "toolu_02", name: "recall", arguments: { question: "where Ana's invoices go" } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [recall] }),
    replyExchange(MODEL, { id: "02", text: "I have nothing saved about that." })
  ];
  const { requests } = await withReplay({ exchanges }, () => chat(store, "ben", "Where do Ana's invoices go?"));
  assert.deepEqual(requests[1]!.view.toolResults, [{ callId: "toolu_02", output: "[]" }]);
  // The same question, asked for Ana, finds her fact: only the bound user id differs.
  assert.deepEqual(await memoryTools(store, "ana").recall("where Ana's invoices go"), [
    "Ana wants invoices sent to billing@ana-studio.example."
  ]);
});

test("a store built with the defaults masks the address, which is why the example keeps personal data", async () => {
  const store = new InMemoryMemoryStore();
  await memoryTools(store, "ana").remember("Ana wants invoices sent to billing@ana-studio.example.");
  assert.deepEqual(await memoryTools(store, "ana").recall("where invoices go"), [
    "Ana wants invoices sent to [REDACTED:pii.email]."
  ]);
});

test("remember stores the fact under the signed-in user", async (t) => {
  withKey(t);
  const store = new InMemoryMemoryStore();
  const remember = { id: "toolu_03", name: "remember", arguments: { fact: "Ben works from Lisbon." } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [remember] }),
    replyExchange(MODEL, { id: "02", text: "Noted." }, { toolResultIncludes: ["stored"] })
  ];
  const { result } = await withReplay({ exchanges }, () => chat(store, "ben", "I work from Lisbon now."));
  assert.equal(result, "Noted.");
  const saved = await store.list("user");
  assert.deepEqual(saved.map((record) => [record.ownerId, record.content]), [["ben", "Ben works from Lisbon."]]);
});
