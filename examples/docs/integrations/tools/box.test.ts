// The Box agent: the model searches for the Q3 plan, reads it as text through Box's download redirect,
// and asks to comment on it; approveTool approves the comment and it reaches Box with the token in its
// header. The download host receives no token. Box's answers are served by a stand-in fetch in Box's own
// response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./box.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "box-fixture-not-a-token";
const ENV = { BOX_ACCESS_TOKEN: FIXTURE_TOKEN };
const FILE = "1001";
const DOWNLOAD = "https://dl.boxcloud.com/d/1/fixture/download";

interface BoxCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Answer requests to api.box.com and dl.boxcloud.com for the length of `run`; pass the rest on. */
async function withBox<T>(run: () => Promise<T>): Promise<{ result: T; calls: BoxCall[] }> {
  const calls: BoxCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.box.com" && url.host !== "dl.boxcloud.com") return previous(input, init);
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body ?? "") });
    const route = `${init?.method ?? "GET"} ${url.host}${url.pathname}`;
    if (route === "GET api.box.com/2.0/search") {
      return Response.json({ total_count: 1, entries: [{ id: FILE, type: "file", name: "Q3 plan.txt", size: 31, modified_at: "2026-10-01T09:00:00-07:00", etag: "3", parent: { id: "55", name: "Plans" } }] });
    }
    if (route === `GET api.box.com/2.0/files/${FILE}/content`) return new Response(null, { status: 302, headers: { location: DOWNLOAD } });
    if (route === "GET dl.boxcloud.com/d/1/fixture/download") return new Response("Q3 plan: ship the importer.", { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "content-length": "27" } });
    if (route === "POST api.box.com/2.0/comments") return Response.json({ id: "c1", type: "comment", message: "Q3 plan: ship the importer.", created_at: "2026-11-20T10:00:00Z" }, { status: 201 });
    return Response.json({ type: "error", status: 404, code: "not_found" }, { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(tool: string, args: Record<string, unknown>) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "box_search", arguments: { query: "Q3 plan" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "box_get_file_text", arguments: { fileId: FILE } }] }),
    replyExchange(MODELS.openai, { id: "03", toolCalls: [{ id: "c3", name: tool, arguments: args }] }),
    replyExchange(MODELS.openai, { id: "04", text: tool === "box_add_comment" ? "Commented on Q3 plan.txt." : "A person has to do that." })
  ];
}

test("the agent finds the plan, reads it as text and the approved comment reaches Box", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay(
    { exchanges: turns("box_add_comment", { fileId: FILE, message: "Q3 plan: ship the importer." }) },
    () => withBox(() => main(ENV))
  );
  const { result, calls } = run;

  assert.equal(result.content, "Commented on Q3 plan.txt.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.host}${c.url.pathname}`), [
    "GET api.box.com/2.0/search",
    `GET api.box.com/2.0/files/${FILE}/content`,
    "GET dl.boxcloud.com/d/1/fixture/download",
    "POST api.box.com/2.0/comments"
  ]);
  assert.equal(calls[0]!.url.searchParams.get("query"), "Q3 plan");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[2]!.headers.Authorization, undefined, "the download host gets no token");
  assert.deepEqual(JSON.parse(calls[3]!.body), { item: { type: "file", id: FILE }, message: "Q3 plan: ship the importer." });

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(found.entries[0], { id: FILE, type: "file", name: "Q3 plan.txt", size: 31, modifiedAt: "2026-10-01T09:00:00-07:00", parentId: "55" });
  const text = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(text.text, "Q3 plan: ship the importer.");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: box_add_comment (high) yes",
    "box_search: ok",
    "box_get_file_text: ok",
    "box_add_comment: ok",
    "answer: Commented on Q3 plan.txt."
  ]);
});

test("a folder the policy does not allow is refused and never reaches Box", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay(
    { exchanges: turns("box_create_folder", { parentId: "0", name: "Archive" }) },
    () => withBox(() => main(ENV))
  );
  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET", "GET"]);
  assert.equal(run.result.toolResults[2]!.ok, false);
  assert.equal(log.mock.calls[0]!.arguments[0], "approval: box_create_folder (high) no");
});

test("allowDelete is off in the example, so the model is offered six Box tools and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay(
    { exchanges: turns("box_add_comment", { fileId: FILE, message: "x" }) },
    () => withBox(() => main(ENV))
  );
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("box_"));
  assert.equal(offered.length, 6);
  assert.ok(!offered.includes("box_delete_file"));
});

test("without BOX_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set BOX_ACCESS_TOKEN/);
});
