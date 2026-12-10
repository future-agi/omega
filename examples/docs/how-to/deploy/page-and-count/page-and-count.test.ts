// Both SDKs use the same real, keyless support-bot server, behind a token digest.
// Runtime files and the copied project live in an ignored .omega directory, removed afterward.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { main } from "./page-and-count.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const PYTHON = fileURLToPath(new URL("./page_and_count.py", import.meta.url));
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
type Result = Awaited<ReturnType<typeof main>>;

let root = "";
let url = "";
let serve: ChildProcess | undefined;
let serveLog = "";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

before(async () => {
  const scratch = join(REPO, ".omega", "docs-tests");
  mkdirSync(scratch, { recursive: true });
  root = realpathSync(mkdtempSync(join(scratch, "page-and-count-")));
  const project = join(root, "support-bot");
  cpSync(PROJECT, project, { recursive: true });
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [
    OMEGA_CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")
  ], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.on("error", (error) => { serveLog += error.message; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined);
    if (health?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health: ${serveLog.replaceAll(TOKEN, "[token]")}`);
});

after(async () => {
  if (serve !== undefined && serve.exitCode === null && serve.signalCode === null) {
    const exited = once(serve, "exit");
    serve.kill("SIGTERM");
    const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
    try { await exited; } finally { clearTimeout(kill); }
  }
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

async function pythonResult(): Promise<Result> {
  const child = spawn("python3", ["-I", "-B", PYTHON], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: root,
      OMEGA_URL: url,
      OMEGA_TOKEN: TOKEN,
      OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const kill = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
  try {
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr.replaceAll(TOKEN, "[token]"));
    assert.equal(stdout.includes(TOKEN), false);
    assert.equal(stderr.includes(TOKEN), false);
    const lines = stdout.trim().split("\n");
    assert.equal(lines.length, 1, "Python prints one JSON line");
    return JSON.parse(lines[0]!) as Result;
  } finally {
    clearTimeout(kill);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

function ids(items: readonly { readonly id: string }[]) {
  return items.map((item) => item.id);
}

function assertSteps(result: Result, language: string) {
  const { namespace, created, runs, threads, crons, assistants } = result;
  assert.ok(namespace.startsWith(`page-and-count-${language}-`));
  assert.equal(created.threadIds.length, 3);
  assert.equal(created.runIds.length, 3);
  assert.equal(created.cronIds.length, 3);
  assert.equal(created.assistantIds.length, 3);

  // The newest run is paused. Filtering must happen BEFORE taking the succeeded pages.
  assert.deepEqual(ids(runs.all.runs), [...created.runIds].reverse());
  assert.deepEqual(runs.all.runs.map((run) => run.status), ["paused", "succeeded", "succeeded"]);
  assert.deepEqual(ids(runs.first.runs), [created.runIds[1]]);
  assert.deepEqual(ids(runs.second.runs), [created.runIds[0]]);
  assert.deepEqual(runs.beyond.runs, []);
  assert.deepEqual(runs.failed.runs, []); // No failing run is manufactured by support-bot.
  assert.ok(runs.all.runs.every((run) => run.threadId === created.threadIds[0]));
  assert.equal(runs.succeededCount, 2);
  // Both SDKs return the server's page unchanged: total counts matches before paging.
  assert.deepEqual(runs.all, { runs: runs.all.runs, total: 3, nextOffset: null });
  assert.deepEqual(runs.first, { runs: runs.first.runs, total: 2, nextOffset: 1 });
  assert.deepEqual(runs.second, { runs: runs.second.runs, total: 2, nextOffset: null });
  assert.deepEqual(runs.beyond, { runs: [], total: 2, nextOffset: null });
  assert.deepEqual(runs.failed, { runs: [], total: 0, nextOffset: null });

  assert.equal(threads.total, 3);
  assert.equal(threads.first.total, 3);
  assert.equal(threads.second.total, 3);
  assert.equal(threads.first.nextOffset, 2);
  assert.equal(threads.second.nextOffset, null);
  assert.deepEqual(ids(threads.first.threads), created.threadIds.slice(0, 2));
  assert.deepEqual(ids(threads.second.threads), created.threadIds.slice(2));
  assert.equal(threads.idleCount, 2);
  assert.equal(threads.idle.total, 2);
  assert.deepEqual(ids(threads.idle.threads), created.threadIds.slice(1));
  for (const thread of [...threads.first.threads, ...threads.second.threads]) {
    assert.equal(thread.metadata.example, namespace);
  }

  assert.equal(crons.total, 2); // Only this example's first thread, not the whole deployment.
  assert.equal(crons.first.length, 1);
  assert.equal(crons.second.length, 1);
  assert.deepEqual(new Set(ids([...crons.first, ...crons.second])),
    new Set(created.cronIds.slice(0, 2)));
  assert.ok([...crons.first, ...crons.second].every((cron) =>
    cron.threadId === created.threadIds[0] && cron.entry === "support" && cron.paused));
  assert.deepEqual(crons.beyond, []);
  assert.equal(crons.emptyCount, 0);

  assert.equal(assistants.total, 2); // Name AND metadata, not all support entry assistants.
  assert.equal(assistants.first.length, 1);
  assert.equal(assistants.second.length, 1);
  assert.deepEqual(new Set(ids([...assistants.first, ...assistants.second])),
    new Set(created.assistantIds.slice(0, 2)));
  for (const assistant of [...assistants.first, ...assistants.second]) {
    assert.ok(assistant.name.includes("Support"));
    const active = assistant.versions.find((item) => item.version === assistant.activeVersion);
    assert.equal(active?.config.metadata?.example, namespace);
  }
  assert.deepEqual(assistants.beyond, []);
  assert.equal(assistants.lowercaseCount, 2); // Name matching ignores case.
}

test("page and count from both SDKs on one real local server", { timeout: 120_000 }, async (t) => {
  let js!: Result;
  await t.test("TypeScript: seeded records, filters, pages and totals", async () => {
    js = await main(url, TOKEN);
    assertSteps(js, "js");
    assert.equal(JSON.stringify(js).includes(TOKEN), false);
  });
  await t.test("Python: same server, independent metadata namespace", async () => {
    const py = await pythonResult();
    assertSteps(py, "py");
    assert.notEqual(py.namespace, js.namespace);
    const client = connect(url, { token: TOKEN });
    assert.equal(await client.threads.count({ metadata: { example: js.namespace } }), 3);
    assert.equal(await client.threads.count({ metadata: { example: py.namespace } }), 3);
  });
  await t.test("run, cron, assistant and thread queries filter, count and page on the server", async () => {
    type Body = { runs?: unknown[]; crons?: unknown[]; presets?: unknown[];
      threads?: unknown[]; total?: number; count?: number };
    const requests: { path: string; query: string; body: Body }[] = [];
    const client = connect(url, {
      token: TOKEN,
      fetch: async (input, init) => {
        assert.equal(new URL(input).origin, url);
        const response = await fetch(input, init);
        requests.push({ path: new URL(input).pathname, query: new URL(input).search,
          body: await response.clone().json() as Body });
        return response;
      }
    });
    const threadId = js.created.threadIds[0]!;
    const metadata = { example: js.namespace };
    const runPage = await client.runs.list({ threadId, status: "succeeded", limit: 1, offset: 1 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.path, `/studio/v1/threads/${threadId}/runs`);
    assert.equal(requests[0]!.query, "?status=succeeded&limit=1&offset=1");
    assert.equal(requests[0]!.body.runs?.length, 1);
    assert.equal(requests[0]!.body.total, 2);
    assert.equal(runPage.runs.length, 1);

    requests.length = 0;
    await client.crons.count({ threadId });
    await client.crons.search({ threadId, limit: 1, offset: 1 });
    assert.equal(requests.length, 2);
    // The server counts and pages: count posts to /crons/count and answers a number; search posts to /crons/search.
    assert.equal(requests[0]!.path, "/studio/v1/crons/count");
    assert.equal(requests[0]!.query, "");
    assert.ok((requests[0]!.body.count ?? 0) >= 2);
    assert.equal(requests[1]!.path, "/studio/v1/crons/search");
    assert.equal(requests[1]!.query, "");
    assert.equal(requests[1]!.body.crons?.length, 1);
    assert.ok((requests[1]!.body.total ?? 0) >= 2);

    requests.length = 0;
    await client.assistants.count({ entry: "support", metadata, name: "Support" });
    await client.assistants.search({ entry: "support", metadata, name: "Support", limit: 1, offset: 1 });
    assert.equal(requests.length, 2);
    // The server counts and pages: count posts to /presets/count and answers a number; search posts to /presets/search.
    assert.equal(requests[0]!.path, "/studio/v1/presets/count");
    assert.equal(requests[0]!.query, "");
    assert.equal(requests[0]!.body.count, 2);
    assert.equal(requests[1]!.path, "/studio/v1/presets/search");
    assert.equal(requests[1]!.query, "");
    assert.equal(requests[1]!.body.presets?.length, 1);
    assert.equal(requests[1]!.body.total, 2);

    requests.length = 0;
    await client.threads.search({ metadata, status: "idle", limit: 1, offset: 1 });
    await client.threads.count({ metadata, status: "idle" });
    assert.equal(requests.length, 2);
    // Search reads the thread list with a query; count posts its filters to /threads/count and answers a number.
    assert.equal(requests[0]!.path, "/studio/v1/threads");
    const query = new URLSearchParams(requests[0]!.query);
    assert.deepEqual(JSON.parse(query.get("metadata")!), metadata);
    assert.equal(query.get("status"), "idle");
    assert.equal(query.get("limit"), "1");
    assert.equal(query.get("offset"), "1");
    assert.equal(requests[0]!.body.threads?.length, 1);
    assert.equal(requests[0]!.body.total, 2);
    assert.equal(requests[1]!.path, "/studio/v1/threads/count");
    assert.equal(requests[1]!.query, "");
    assert.equal(requests[1]!.body.count, 2);
    assert.equal((await fetch(`${url}/studio/v1/threads`)).status, 401);
  });
  await t.test("HTTP run lists filter before paging on both routes, with matching totals", async () => {
    type Page = { runs: Result["runs"]["all"]["runs"]; total: number; nextOffset: number | null };
    for (const path of ["/studio/v1/runs", `/studio/v1/threads/${js.created.threadIds[0]}/runs`]) {
      const get = (query: string) => fetch(`${url}${path}${query}`, {
        headers: { authorization: `Bearer ${TOKEN}` }
      });
      const page = async (query: string): Promise<Page> => {
        const response = await get(query);
        assert.equal(response.status, 200);
        return await response.json() as Page;
      };
      const all = await page("");
      const expectedTotal = path === "/studio/v1/runs" ? 6 : 3;
      assert.equal(all.total, expectedTotal);
      assert.equal(all.runs.length, expectedTotal); // No HTTP limit means all matches.
      assert.equal(all.nextOffset, null);
      const matches = all.runs.filter((run) => run.status === "succeeded");
      assert.equal(matches.length, expectedTotal * 2 / 3);
      const first = await page("?status=succeeded&limit=1&offset=0");
      assert.deepEqual(first, { runs: matches.slice(0, 1), total: matches.length, nextOffset: 1 });
      assert.deepEqual(await page("?status=succeeded&limit=1&offset=1"), {
        runs: matches.slice(1, 2), total: matches.length, nextOffset: matches.length > 2 ? 2 : null
      });
      assert.deepEqual(await page(`?status=succeeded&limit=1&offset=${matches.length}`), {
        runs: [], total: matches.length, nextOffset: null
      });
      assert.deepEqual(await page("?status=failed&limit=1"), { runs: [], total: 0, nextOffset: null });
      assert.deepEqual(await page("?status=succeeded&offset=1"), {
        runs: matches.slice(1), total: matches.length, nextOffset: null
      });
      const combined = all.runs.filter((run) => ["paused", "succeeded"].includes(run.status));
      assert.deepEqual(await page("?status=paused,succeeded&limit=1"), {
        runs: combined.slice(0, 1), total: combined.length, nextOffset: 1
      });
      for (const query of ["?limit=0", "?limit=1001", "?offset=-1", "?status=bogus", "?unknown=1"]) {
        const refused = await get(query);
        assert.equal(refused.status, 400);
        assert.equal((await refused.json()).error.code, "invalid_request");
      }
      assert.equal((await fetch(`${url}${path}?limit=1`)).status, 401);
    }
  });
  assert.equal(serveLog.includes(TOKEN), false);
});
