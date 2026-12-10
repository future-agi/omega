// The run analytics page's two-model project (deploy/metrics.md, "Per-model rows"): served with `omega serve`, a price
// set for model-a, two triage runs and one summarize run, then `by=model` over today and yesterday. model-a shows a
// cost, model-b shows `cost.usd: null` with reason `no-price`, and yesterday's bucket is empty. Keyless: both models
// are function models that report token counts. The project is copied under the ignored .omega/ tree.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { OMEGA_CLI } from "../omega-deploy/session.ts";

const PROJECT = fileURLToPath(new URL("./two-models/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../../.omega/docs-two-models/", import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Group { readonly key: string; readonly runs: number; readonly cost: { readonly usd: number | null; readonly unpriced: ReadonlyArray<{ readonly model: string; readonly reason: string }> } }
interface Bucket { readonly total: { readonly runs: number }; readonly groups: readonly Group[] }

test("the two-model project gives per-model rows: a priced model-a and an unpriced model-b", { timeout: 120_000 }, async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const root = mkdtempSync(join(SCRATCH, "case-"));
  const project = join(root, "project"), tokenFile = join(root, "serve-token");
  cpSync(PROJECT, project, { recursive: true });
  let serve: ChildProcess | undefined, serveLog = "";
  try {
    const port = await freePort();
    serve = spawn(process.execPath, [OMEGA_CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port), "--store", join(root, "runs.sqlite"),
      "--token-file", tokenFile, "--create-token-file"], { env: { ...process.env, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    const url = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 300 && (await fetch(`${url}/health`).catch(() => undefined))?.status !== 200; attempt += 1) {
      if (serve.exitCode !== null) throw new Error(`omega serve exited: ${serveLog}`);
      await sleep(100);
    }
    const token = readFileSync(tokenFile, "utf8").trim();
    const api = async (path: string, method = "GET", body?: unknown) => {
      const response = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    // The capability, from GET /studio/v1/info with the same bearer.
    assert.ok(((await api("/studio/v1/info")).body["capabilities"] as string[]).includes("run-analytics"));
    assert.equal((await api("/studio/v1/prices/model-a", "PUT", { inputPerMillionUsd: 0.5, outputPerMillionUsd: 1.5 })).status, 200);
    for (const entry of ["triage", "triage", "summarize"]) assert.equal((await api("/studio/v1/runs", "POST", { entry, input: "hello" })).status, 200, serveLog);
    const day = 86_400_000, today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
    const since = new Date(today - day).toISOString(), until = new Date(today + day).toISOString();
    const answer = await api(`/studio/v1/runs/analytics?since=${since}&until=${until}&bucket=day&by=model`);
    assert.equal(answer.status, 200);
    const buckets = answer.body["buckets"] as Bucket[];
    assert.equal(buckets.length, 2);
    assert.equal(buckets[0]!.total.runs, 0, "yesterday's bucket is empty: Studio sets createdAt when a run starts");
    const groups = new Map(buckets[1]!.groups.map((group) => [group.key, group]));
    // model-a: 2 calls of 100 input and 20 output tokens at $0.50 and $1.50 per million.
    assert.deepEqual({ runs: groups.get("model-a")?.runs, usd: groups.get("model-a")?.cost.usd }, { runs: 2, usd: 0.00016 });
    assert.equal(groups.get("model-b")?.runs, 1);
    assert.equal(groups.get("model-b")?.cost.usd, null);
    assert.deepEqual(groups.get("model-b")?.cost.unpriced.map((item) => [item.model, item.reason]), [["model-b", "no-price"]]);
  } finally {
    serve?.kill("SIGTERM");
    if (serve !== undefined && serve.exitCode === null) await new Promise((resolve) => serve!.once("exit", resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
