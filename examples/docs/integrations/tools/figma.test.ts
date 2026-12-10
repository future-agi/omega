// The Figma agent: the model reads the file, asks to post a comment pinned to a frame, and approveTool approves it, so it
// reaches Figma with the token in the X-Figma-Token header. A comment pinned to no node is refused before any request
// leaves. Figma's answers are served by a stand-in fetch in Figma's own response format; the model's turns are replayed
// in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./figma.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_TOKEN = "figma-fixture-not-a-token";
const FILE_KEY = "FixtureFileKey0001";
const ENV = { FIGMA_TOKEN: FIXTURE_TOKEN, FIGMA_FILE_KEY: FILE_KEY };

interface FigmaCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const FILE = {
  name: "Sign-up flow", lastModified: "2024-05-01T10:00:00Z", version: "123",
  document: { id: "0:0", name: "Document", type: "DOCUMENT", children: [
    { id: "0:1", name: "Screens", type: "CANVAS", children: [{ id: "1:2", name: "Sign up", type: "FRAME", fills: [{ type: "SOLID" }] }] }
  ] }
};

const REPLIES: Record<string, unknown> = {
  [`GET /v1/files/${FILE_KEY}`]: FILE,
  [`POST /v1/files/${FILE_KEY}/comments`]: { id: "1002", message: "Use 'Create account' on the button.", user: { handle: "reviewer" }, created_at: "2024-05-02T10:00:00Z", client_meta: { node_id: "1:2" } }
};

/** Answer requests to api.figma.com from REPLIES for the length of `run`; pass the rest on. */
async function withFigma<T>(run: () => Promise<T>): Promise<{ result: T; calls: FigmaCall[] }> {
  const calls: FigmaCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.figma.com") return previous(input, init);
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ status: 404, err: "Not found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(pinned: boolean) {
  const comment = { fileKey: FILE_KEY, message: "Use 'Create account' on the button.", ...(pinned ? { nodeId: "1:2" } : {}) };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "figma_get_file", arguments: { fileKey: FILE_KEY, depth: 3 } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "figma_post_comment", arguments: comment }] }),
    replyExchange(MODELS.openai, { id: "03", text: pinned ? "Left a comment on the Sign up frame." : "That comment needs a person to approve it." })
  ];
}

test("the agent reads the file, and the approved pinned comment reaches Figma", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(true) }, () => withFigma(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Left a comment on the Sign up frame.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /v1/files/${FILE_KEY}`, `POST /v1/files/${FILE_KEY}/comments`]);
  for (const call of calls) {
    assert.equal(call.headers["X-Figma-Token"], FIXTURE_TOKEN);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token stays out of the URL");
  }
  assert.deepEqual(calls[1]!.body, { message: "Use 'Create account' on the button.", client_meta: { node_id: "1:2", node_offset: { x: 0, y: 0 } } });

  const file = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(file.document.children[0].children[0].name, "Sign up");
  assert.ok(!JSON.stringify(file).includes("fills"), "fields outside the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token does not reach the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: figma_post_comment (high) yes",
    "figma_get_file: ok",
    "figma_post_comment: ok",
    "answer: Left a comment on the Sign up frame."
  ]);
});

test("a comment pinned to no node is refused and never reaches Figma", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(false) }, () => withFigma(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: figma_post_comment (high) no",
    "figma_get_file: ok",
    "figma_post_comment: refused"
  ]);
});

test("the model is offered the Figma tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(true) }, () => withFigma(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("figma_"));
  assert.equal(names.length, 8);
  assert.ok(!names.includes("figma_delete_comment"));
});

test("without the Figma settings the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set FIGMA_TOKEN/);
});
