// The run feedback page: its TypeScript and Python code store one item on a run, read it back by key and delete it,
// against a loopback stand-in for the server's run feedback routes. No model and no network beyond loopback.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { promisify } from "node:util";
import { RemoteAgentError, type RemoteRunFeedbackList } from "@omega/sdk";
import { connectTo, main, nextPage, score } from "./feedback.ts";

const run = promisify(execFile);
const TOKEN = "test-feedback-token-0123456789";
const RUN = "run_1";

interface Seen { method: string; url: string; body: unknown; key: string | undefined }

async function standIn(): Promise<{ server: Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const items: Array<Record<string, unknown>> = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const method = request.method ?? "GET", url = request.url ?? "";
    seen.push({ method, url, body: text === "" ? undefined : JSON.parse(text), key: request.headers["idempotency-key"] as string | undefined });
    const reply = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { error: { code: "unauthorized", message: "Send the deployment's token." } });
    if (method === "POST") {
      const item = { protocol: "studio-run-feedback/1", id: `fb_${items.length + 1}`, runId: RUN, score: null, value: null, comment: null, correction: null,
        source: "api", actor: "token", createdAt: "2026-11-15T10:00:00.000Z", mine: true, ...JSON.parse(text) };
      items.push(item);
      return reply(201, { protocol: "studio-run-feedback/1", feedback: item });
    }
    if (method === "DELETE") return reply(200, { protocol: "studio-run-feedback/1", id: url.split("/").pop(), runId: RUN, deleted: true });
    return reply(200, { protocol: "studio-run-feedback/1", feedback: items, nextCursor: null });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const WIRE = [
  ["POST", "/studio/v1/runs/run_1/feedback"],
  ["GET", "/studio/v1/runs/run_1/feedback?key=correctness&limit=10"],
  ["DELETE", "/studio/v1/runs/run_1/feedback/fb_1"]
];

test("the TypeScript code stores feedback with an idempotency key, lists it by key and deletes it", async () => {
  const { server, url, seen } = await standIn();
  try {
    const done = await main(url, TOKEN, RUN);
    assert.equal(done.stored.key, "correctness");
    assert.equal(done.stored.score, 1);
    assert.deepEqual(done.page.feedback.map((item) => item.id), ["fb_1"]);
    assert.equal(done.deleted.deleted, true);
    assert.deepEqual(seen.map((call) => [call.method, call.url]), WIRE);
    assert.match(seen[0]?.key ?? "", /^[0-9a-f-]{36}$/);
  } finally { server.close(); }
});

test("the Python code makes the same three requests", { timeout: 60_000 }, async () => {
  const { server, url, seen } = await standIn();
  try {
    const root = new URL("../../../../../sdks/python/omega_client/src", import.meta.url).pathname;
    // `-I` ignores PYTHONPATH, so the isolated run adds the client's source itself.
    const path = new URL("./feedback.py", import.meta.url).pathname;
    const code = `import sys, runpy; sys.path.insert(0, ${JSON.stringify(root)}); runpy.run_path(${JSON.stringify(path)}, run_name="__main__")`;
    const { stdout } = await run("python3", ["-I", "-c", code], {
      env: { PATH: process.env.PATH ?? "", OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_RUN_ID: RUN }
    });
    const done = JSON.parse(stdout) as { stored: { key: string }; deleted: { deleted: boolean } };
    assert.equal(done.stored.key, "correctness");
    assert.equal(done.deleted.deleted, true);
    assert.deepEqual(seen.map((call) => [call.method, call.url]), WIRE);
    assert.match(seen[0]?.key ?? "", /^[0-9a-f-]{36}$/);
  } finally { server.close(); }
});

test("the next page passes nextCursor back as cursor, and the last page reads no further", async () => {
  const { server, url, seen } = await standIn();
  try {
    const client = connectTo(url, TOKEN);
    const last: RemoteRunFeedbackList = { protocol: "studio-run-feedback/1", feedback: [], nextCursor: null };
    assert.equal(await nextPage(client, RUN, last), undefined);
    const page = await nextPage(client, RUN, { ...last, nextCursor: "c2" });
    assert.deepEqual(page?.feedback, []);
    assert.deepEqual(seen.map((call) => [call.method, call.url]), [["GET", "/studio/v1/runs/run_1/feedback?key=correctness&limit=10&cursor=c2"]]);
  } finally { server.close(); }
});

test("the Python next page and the asyncio client read the same routes", { timeout: 60_000 }, async () => {
  const { server, url, seen } = await standIn();
  try {
    const root = new URL("../../../../../sdks/python/omega_client/src", import.meta.url).pathname;
    const path = new URL("./feedback.py", import.meta.url).pathname;
    const code = [
      `import sys, runpy, asyncio, json; sys.path.insert(0, ${JSON.stringify(root)})`,
      `m = runpy.run_path(${JSON.stringify(path)})`,
      `client = m["connect_to"](sys.argv[1], sys.argv[2])`,
      `last = {"protocol": "studio-run-feedback/1", "feedback": [], "nextCursor": None}`,
      `print(json.dumps([m["next_page"](client, "${RUN}", last), m["next_page"](client, "${RUN}", {**last, "nextCursor": "c2"}), asyncio.run(m["review_async"](sys.argv[1], sys.argv[2], "${RUN}"))]))`
    ].join("\n");
    const { stdout } = await run("python3", ["-I", "-c", code, url, TOKEN], { env: { PATH: process.env.PATH ?? "" } });
    const [none, next, asyncPage] = JSON.parse(stdout) as [null, { feedback: unknown[] }, { feedback: unknown[]; nextCursor: null }];
    assert.equal(none, null);
    assert.deepEqual(next.feedback, []);
    assert.equal(asyncPage.nextCursor, null);
    assert.deepEqual(seen.map((call) => [call.method, call.url]), [
      ["GET", "/studio/v1/runs/run_1/feedback?key=correctness&limit=10&cursor=c2"],
      ["GET", "/studio/v1/runs/run_1/feedback?key=correctness&limit=10"]
    ]);
  } finally { server.close(); }
});

test("a wrong token is a RemoteAgentError that says what to send and holds no token", async () => {
  const { server, url } = await standIn();
  try {
    await assert.rejects(score(connectTo(url, "another-token-0123456789"), RUN), (error: unknown) => {
      assert.ok(error instanceof RemoteAgentError);
      assert.equal(error.status, 401);
      assert.ok(!error.message.includes("another-token"));
      return true;
    });
  } finally { server.close(); }
});
