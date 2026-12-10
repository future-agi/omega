// Both SDKs add rows to and filter datasets on the same real, keyless support-bot server, behind a token digest.
// Runtime files and the copied project live in an ignored .omega directory, removed afterward.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import type { main } from "./dataset-rows.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const TYPESCRIPT = fileURLToPath(new URL("./dataset-rows.ts", import.meta.url));
const PYTHON = fileURLToPath(new URL("./dataset_rows.py", import.meta.url));
const PYTHON_EXECUTABLE = process.env.OME_PROOF ? join(process.env.OME_PROOF, "venv", "bin", "python") : "python3";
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
  root = realpathSync(mkdtempSync(join(scratch, "dataset-rows-")));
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

const PY_RUN_EXAMPLE = `import os, runpy, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
runpy.run_path(sys.argv[1], run_name="__main__")
`;

async function runExample(language: "js" | "py"): Promise<Result> {
  const typescript = language === "js";
  const child = spawn(typescript ? process.execPath : PYTHON_EXECUTABLE,
    typescript ? ["--import", "tsx", TYPESCRIPT] : ["-I", "-B", "-c", PY_RUN_EXAMPLE, PYTHON], {
    cwd: typescript ? REPO : root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: root,
      OMEGA_URL: url,
      OMEGA_TOKEN: TOKEN,
      OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src"),
      ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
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
    assert.equal(lines.length, 1, `${language} prints one JSON line`);
    const result = JSON.parse(lines[0]!) as Result;
    assert.equal(lines[0], JSON.stringify(result), `${language} prints compact JSON`);
    return result;
  } finally {
    clearTimeout(kill);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

function assertSteps(result: Result, language: string) {
  assert.ok(result.name.startsWith(`support-questions-${language}-`));
  assert.deepEqual(result.added, {
    protocol: "studio-datasets/1", dataset: result.name, added: 5, rows: 5, batches: 3, replayed: 0, complete: true, errors: [], notSent: 0
  });
  assert.deepEqual(result.replay, { ...result.added, replayed: 3 });
  assert.deepEqual(result.refused, { status: 401, code: "invalid_token" });
  assert.deepEqual(result.filtered, {
    test: ["Refund for order 7?", "Is there a student discount?"],
    gold: ["Where is order 42?", "Refund for order 7?", "How do I reset my password?"],
    refunds: ["Refund for order 7?"]
  });
}

// 100 rows of about 3 KB each at the default batch size: over the server's 200,000-byte body limit as one request, so
// both clients cut the batches by bytes and the server stores every row.
const bigRows = (tag: string) => Array.from({ length: 100 }, (_, index) => ({ input: { n: index, text: `${tag}-${index} ` + "x".repeat(3000) } }));
const PY_BIG = `import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], token=os.environ["OMEGA_TOKEN"])
rows = [{"input": {"n": index, "text": f"py-{index} " + "x" * 3000}} for index in range(100)]
result = client.datasets.add_rows(os.environ["BIG_NAME"], rows)
stored = client.datasets.get(os.environ["BIG_NAME"])
print(json.dumps({"result": result, "stored": len(stored["rows"])}))
`;

test("100 rows of 3 KB are stored whole from both SDKs, in batches under the body limit", async () => {
  const client = connect(url, { token: TOKEN });
  const name = `big-ts-${randomBytes(4).toString("hex")}`;
  const added = await client.datasets.addRows(name, bigRows("ts"));
  assert.equal(added.complete, true, JSON.stringify(added.errors));
  assert.equal(added.added, 100);
  assert.ok(added.batches >= 2, `batches ${added.batches}`);
  assert.equal((await client.datasets.get(name)).rows.length, 100);

  const pyName = `big-py-${randomBytes(4).toString("hex")}`;
  const child = spawn(PYTHON_EXECUTABLE, ["-I", "-B", "-c", PY_BIG], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: root, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, BIG_NAME: pyName,
      OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src") },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr.replaceAll(TOKEN, "[token]"));
  const py = JSON.parse(stdout) as { result: { complete: boolean; added: number; batches: number }; stored: number };
  assert.equal(py.result.complete, true, stdout);
  assert.equal(py.result.added, 100);
  assert.ok(py.result.batches >= 2, `batches ${py.result.batches}`);
  assert.equal(py.stored, 100);
});

test("dataset rows from both SDKs", async (t) => {
  let js: Result | undefined;
  await t.test("TypeScript: add rows in batches, see a refused first batch, filter rows", async () => {
    js = await runExample("js");
    assertSteps(js, "js");
  });
  await t.test("Python: the same steps on the same server", async () => {
    const py = await runExample("py");
    assertSteps(py, "py");
    assert.notEqual(py.name, js?.name);
  });
  await t.test("the rows are stored with their splits, and the refused call added nothing", async () => {
    const client = connect(url, { token: TOKEN });
    const stored = await client.datasets.get(js!.name);
    assert.equal(stored.rows.length, 5);
    assert.deepEqual(stored.rows.map((row) => row.split ?? null), ["train", "train", "test", "test", null]);
    assert.equal(stored.rows[3]!.output, null);
  });
});

type BulkExchange = {
  key: string | undefined;
  body: Buffer;
  status: number;
  replayed: string | null;
  receipt: { added: { id: string }[]; rows: number; replayed: boolean };
};

async function holdSecondBatch(name: string) {
  const path = `/studio/v1/datasets/${name}/rows:bulk`;
  const exchanges: BulkExchange[] = [];
  let release: (() => void) | undefined;
  let markHeld!: () => void;
  const held = new Promise<void>(resolve => { markHeld = resolve; });
  const server = createHttpServer((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== path) {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const name of ["authorization", "content-type", "idempotency-key"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 16_000) throw new Error("Relay request exceeded its byte limit");
        chunks.push(bytes);
      }
      const body = Buffer.concat(chunks);
      const upstream = await fetch(`${url}${path}`, {
        method: "POST", headers, body: Uint8Array.from(body), redirect: "error", signal: AbortSignal.timeout(8_000)
      });
      const answer = Buffer.from(await upstream.arrayBuffer());
      const exchange = {
        key: headers.get("idempotency-key") ?? undefined, body, status: upstream.status,
        replayed: upstream.headers.get("idempotent-replayed"),
        receipt: JSON.parse(answer.toString("utf8")) as BulkExchange["receipt"]
      };
      exchanges.push(exchange);
      const deliver = () => {
        // Omit the replay header to verify that both SDKs use the body marker.
        if (!res.destroyed) res.writeHead(exchange.status, { "content-type": "application/json" }).end(answer);
      };
      if (exchanges.length === 2 && exchange.status === 201) {
        release = deliver;
        markHeld();
      } else {
        deliver();
      }
    })().catch(() => { res.destroy(); });
  });
  server.setTimeout(15_000, socket => { socket.destroy(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, held, exchanges,
    async close() {
      release?.();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  };
}

const replayRows = [
  { input: { question: "Where is my order?" }, output: "Track your parcel", split: "train" },
  { input: { question: "Can I get a receipt?" }, output: "Open order history", split: "train" },
  { input: { question: "How can I return this?", tags: ["returns", "orders"] }, output: { steps: ["Open a return"] }, split: "test" },
  { input: { question: "Does my voucher expire?" }, output: null, split: "test" },
  { input: { question: "Do you ship abroad?" }, output: null }
];
type UploadSummary = { complete: boolean; added: number; rows: number | null; batches: number; replayed: number; notSent: number };

const PY_REPLAY = `import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
name, upload_id, mode, rows_json = sys.argv[1:]
client = connect(os.environ["OMEGA_URL"], token=os.environ["OMEGA_TOKEN"], timeout=3 if mode == "partial" else 8)
result = client.datasets.add_rows(name, json.loads(rows_json), batch_size=2, idempotency_key=upload_id)
print(json.dumps({key: result[key] for key in ("complete", "added", "rows", "batches", "replayed", "notSent")}))
`;

async function pythonUpload(origin: string, name: string, uploadId: string, mode: "partial" | "replay"): Promise<UploadSummary> {
  const child = spawn(PYTHON_EXECUTABLE, ["-I", "-B", "-c", PY_REPLAY, name, uploadId, mode, JSON.stringify(replayRows)], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: root, OMEGA_URL: origin, OMEGA_TOKEN: TOKEN,
      HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY, ALL_PROXY: process.env.ALL_PROXY, NO_PROXY: process.env.NO_PROXY,
      OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const kill = setTimeout(() => { child.kill("SIGKILL"); }, 15_000);
  try {
    const [code] = await once(child, "close");
    assert.ok(!stdout.includes(TOKEN) && !stderr.includes(TOKEN), "Python output omits the fixture credential");
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout) as UploadSummary;
  } finally {
    clearTimeout(kill);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

function progress({ complete, added, rows, batches, replayed, notSent }: UploadSummary): UploadSummary {
  return { complete, added, rows, batches, replayed, notSent };
}

for (const language of ["TypeScript", "Python"] as const) {
  test(`${language}: replay a full upload after losing the committed second batch's response`, async () => {
    const name = `replay-${language.toLowerCase()}-${randomBytes(4).toString("hex")}`;
    const idempotencyKey = `upload-${randomBytes(8).toString("hex")}`;
    const relay = await holdSecondBatch(name);
    const controller = new AbortController();
    try {
      const direct = connect(url, { token: TOKEN });
      const client = connect(relay.origin, { token: TOKEN });
      const options = { batchSize: 2, idempotencyKey };
      let partial: UploadSummary;
      if (language === "TypeScript") {
        const firstOptions = { ...options, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) };
        const pending = client.datasets.addRows(name, replayRows, firstOptions);
        await Promise.race([relay.held, pending.then(() => { throw new Error("Upload ended before the relay held the second response"); })]);
        controller.abort();
        partial = await pending;
      } else {
        partial = await pythonUpload(relay.origin, name, idempotencyKey, "partial");
      }
      assert.deepEqual(progress(partial), { complete: false, added: 2, rows: 2, batches: 1, replayed: 0, notSent: 1 });
      assert.equal(relay.exchanges.length, 2);
      const held = relay.exchanges[1]!;
      assert.equal(held.status, 201);
      assert.equal(held.receipt.rows, 4);
      assert.equal(held.receipt.added.length, 2);
      const readBack = () => direct.datasets.get(name, { signal: AbortSignal.timeout(8_000) });
      const beforeReplay = (await readBack()).rows;
      assert.equal(beforeReplay.length, 4);
      assert.deepEqual(beforeReplay.slice(2).map(row => row.id), held.receipt.added.map(row => row.id));

      const replayOptions = { ...options, signal: AbortSignal.timeout(10_000) };
      const replay = language === "TypeScript"
        ? await client.datasets.addRows(name, replayRows, replayOptions)
        : await pythonUpload(relay.origin, name, idempotencyKey, "replay");
      const stored = (await readBack()).rows;
      assert.deepEqual(stored.map(({ input, output, split }) => ({ input, output, ...(split === undefined ? {} : { split }) })),
        replayRows, "storage contains exactly the original rows");
      assert.deepEqual(stored.slice(0, 4).map(row => row.id), beforeReplay.map(row => row.id));
      assert.deepEqual(progress(replay), { complete: true, added: 5, rows: 5, batches: 3, replayed: 2, notSent: 0 });

      assert.equal(relay.exchanges.length, 5);
      const [first, second, firstReplay, secondReplay, tail] = relay.exchanges as [BulkExchange, BulkExchange, BulkExchange, BulkExchange, BulkExchange];
      assert.ok(relay.exchanges.every(({ key }) => key !== undefined && key.length > 0), "each request carries a wire key");
      assert.equal(new Set([first.key, second.key, tail.key]).size, 3, "different batches carry distinct wire keys");
      assert.equal(tail.replayed, null);
      assert.equal(tail.receipt.replayed, false);
      for (const [original, repeated] of [[first, firstReplay], [second, secondReplay]] as const) {
        assert.equal(original.replayed, null);
        assert.equal(original.receipt.replayed, false);
        assert.equal(repeated.key, original.key);
        assert.deepEqual(repeated.body, original.body);
        assert.equal(repeated.replayed, "true");
        assert.deepEqual(repeated.receipt, { ...original.receipt, replayed: true });
      }
    } finally {
      controller.abort();
      await relay.close();
    }
  });
}
