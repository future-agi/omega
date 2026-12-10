// The Dropbox agent: the model downloads a notes file, asks to upload a summary, and approveTool approves a new file
// under /Notes, which reaches Dropbox's content endpoint with the token in its header. An overwrite is refused before any
// request leaves. Dropbox's answers are served by a stand-in fetch in Dropbox's own response format; the model's turns
// are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./dropbox.ts";

// A plainly fake value for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "dropbox-fixture-not-a-token";
const ENV = { DROPBOX_ACCESS_TOKEN: FIXTURE_TOKEN };

interface DropboxCall {
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

const MEETING = { ".tag": "file", name: "Meeting.md", path_display: "/Notes/Meeting.md", id: "id:fixture0001", size: 64, sharing_info: { read_only: false } };
const SUMMARY = { ".tag": "file", name: "Meeting summary.md", path_display: "/Notes/Meeting summary.md", id: "id:fixture0002", size: 40 };

/** Answer requests to the Dropbox API hosts for the length of `run`; pass the rest on. */
async function withDropbox<T>(run: () => Promise<T>): Promise<{ result: T; calls: DropboxCall[] }> {
  const calls: DropboxCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "content.dropboxapi.com" && url.host !== "api.dropboxapi.com") return previous(input, init);
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : String(init.body) });
    if (url.pathname === "/2/files/download") {
      return new Response("Agenda: launch date.\nDecision: ship on Friday.\nOwner: Ada.", { status: 200, headers: { "dropbox-api-result": JSON.stringify(MEETING) } });
    }
    if (url.pathname === "/2/files/upload") return new Response(JSON.stringify(SUMMARY), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error_summary: "path/not_found/.." }), { status: 409 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(mode: "add" | "overwrite") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "dropbox_download_text", arguments: { path: "/Notes/Meeting.md" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "dropbox_upload_text", arguments: { path: "/Notes/Meeting summary.md", text: "Ship on Friday.", mode } }] }),
    replyExchange(MODELS.openai, { id: "03", text: mode === "add" ? "Saved the summary." : "Replacing a file needs a person to approve it." })
  ];
}

test("the agent reads the notes, and the approved new file reaches Dropbox", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("add") }, () => withDropbox(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Saved the summary.");
  assert.deepEqual(calls.map((c) => `${c.url.host}${c.url.pathname}`), ["content.dropboxapi.com/2/files/download", "content.dropboxapi.com/2/files/upload"]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.deepEqual(JSON.parse(calls[1]!.headers["Dropbox-API-Arg"]!), { path: "/Notes/Meeting summary.md", mode: "add", autorename: false, mute: false });
  assert.equal(calls[1]!.body, "Ship on Friday.");

  const download = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.match(download.text, /ship on Friday/);
  assert.equal(download.metadata.sharing_info, undefined, "fields outside the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: dropbox_upload_text (high) yes",
    "dropbox_download_text: ok",
    "dropbox_upload_text: ok",
    "answer: Saved the summary."
  ]);
});

test("an overwrite is refused and never reaches Dropbox", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("overwrite") }, () => withDropbox(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.url.pathname), ["/2/files/download"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: dropbox_upload_text (high) no",
    "dropbox_download_text: ok",
    "dropbox_upload_text: refused"
  ]);
});

test("the model is offered the Dropbox tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("add") }, () => withDropbox(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("dropbox_"));
  assert.equal(names.length, 8);
  assert.ok(!names.includes("dropbox_delete"));
});

test("without the Dropbox token the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set DROPBOX_ACCESS_TOKEN/);
});
