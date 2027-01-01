// The Anthropic page: the anthropic: prefix runs the real Messages API provider against Anthropic's
// recorded replies. The tests pin what Anthropic receives, and the behaviours the page states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicMessagesProvider, createProviderFromModel, runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { withDefaultServerTools, withReplay } from "../../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import { main as countTokens } from "./anthropic-count-tokens.ts";
import { main as longAnswers } from "./anthropic-max-tokens.ts";
import { main as output } from "./anthropic-output.ts";
import { main } from "./anthropic.ts";
import { PDF } from "./support-checks.ts";

type Json = Record<string, unknown>;

test("anthropic: the agent runs on the Messages API", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(
    withDefaultServerTools("anthropic/tool-call"),
    main,
  );
  assert.equal(result.content, "27 + 15 = 42.");
  assert.deepEqual(
    requests.map((r) => r.url),
    ["https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/messages"],
  );
  assert.equal(requests[0]!.headers["anthropic-version"], "2023-06-01");
  const first = requests[0]!.body;
  // The first request offers a tool (an agent loop), so prompt caching marks its system block from turn one.
  assert.deepEqual(
    first.system,
    [{ type: "text", text: "Use the add tool.", cache_control: { type: "ephemeral", ttl: "5m" } }],
    "the system prompt is a top-level block",
  );
  assert.equal(first.max_tokens, 4096, "the prefix route sends max_tokens 4096");
  assert.equal("thinking" in first, false, "no thinking on the prefix route");
  const last = (requests[1]!.body.messages as Json[]).at(-1)!;
  assert.deepEqual(
    (last.content as Json[]).map((block) => block.type),
    ["tool_result"],
  );
});

test("anthropic: the output script prints what Anthropic received", async () => {
  assert.deepEqual(await output(), [
    "request 1: POST https://api.anthropic.com/v1/messages",
    "  headers: x-api-key: <ANTHROPIC_API_KEY>, anthropic-version: 2023-06-01",
    "  body: model claude-sonnet-4-6, max_tokens 4096, stream true",
    "  system: Use the add tool.",
    "  tools: add, web_search, web_fetch",
    "  messages:",
    "    user: What is 27 + 15?",
    "request 2: POST https://api.anthropic.com/v1/messages",
    "  headers: x-api-key: <ANTHROPIC_API_KEY>, anthropic-version: 2023-06-01",
    "  body: model claude-sonnet-4-6, max_tokens 4096, stream true",
    "  system: Use the add tool.",
    "  tools: add, web_search, web_fetch",
    "  messages:",
    "    user: What is 27 + 15?",
    '    assistant: tool_use add {"a":27,"b":15}',
    '    user: tool_result {"sum":42}',
    "answer: 27 + 15 = 42.",
    "usage: 142 input and 27 output tokens over 2 calls",
  ]);
});

test("anthropic: claude: builds the same provider class with the same key variable", () => {
  const env = { ANTHROPIC_API_KEY: "k" };
  const claude = createProviderFromModel(MODELS.claude, { env, retry: false });
  assert.ok(claude instanceof AnthropicMessagesProvider);
  assert.equal(claude.id, MODELS.claude);
  assert.ok(
    createProviderFromModel(MODELS.anthropic, { env, retry: false }) instanceof
      AnthropicMessagesProvider,
  );
});

test("anthropic: maxTokens on AnthropicMessagesProvider raises the 4,096-token default", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        replyExchange(
          MODELS.anthropic,
          { text: "The moon's gravity pulls the oceans." },
          { body: { max_tokens: 16000 } },
        ),
      ],
    },
    longAnswers,
  );
  assert.equal(result.content, "The moon's gravity pulls the oceans.");
  assert.equal(requests[0]!.body.model, "claude-sonnet-4-6");
});

test("anthropic: a PDF file part reaches Claude as a document block", async () => {
  const { requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.anthropic, { text: "I cannot read it." })] },
    () =>
      runAgent({ name: "Reader", instructions: "Summarise the file.", model: MODELS.anthropic }, [
        { type: "text", text: "Summarise this." },
        { type: "file", mimeType: "application/pdf", data: PDF },
      ]),
  );
  const blocks = (requests[0]!.body.messages as Json[])[0]!.content as Json[];
  assert.deepEqual(blocks, [
    { type: "text", text: "Summarise this." },
    {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: PDF },
      citations: { enabled: true },
    },
  ]);
});

test("anthropic: countModelInputTokens posts the turn's body to count_tokens and returns input_tokens", async (t) => {
  const calls: { url: string; body: Json }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Json });
    return new Response(JSON.stringify({ input_tokens: 21 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const before = process.env.OMEGA_ANTHROPIC_SERVER_TOOLS;
  process.env.OMEGA_ANTHROPIC_SERVER_TOOLS = "off";
  try {
    assert.equal(await countTokens(), 21);
  } finally {
    if (before === undefined) delete process.env.OMEGA_ANTHROPIC_SERVER_TOOLS;
    else process.env.OMEGA_ANTHROPIC_SERVER_TOOLS = before;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.anthropic.com/v1/messages/count_tokens");
  assert.equal(calls[0]!.body.model, "claude-sonnet-4-6");
  assert.equal("max_tokens" in calls[0]!.body, false);
});
