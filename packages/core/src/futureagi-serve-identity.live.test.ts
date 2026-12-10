/**
 * LIVE (W1-OSS-DEPLOY-IDENTITY): the real `omega serve`, as a deployed container runs it, tracing to Future
 * AGI with a deployment's identity, and what reaches Future AGI when the server gets SIGTERM mid-run.
 *
 * Gated on a built CLI, never in CI by default:
 *
 *   pnpm --filter "@omega/cli..." build
 *   OMEGA_TEST_SERVE_CLI=$PWD/packages/cli/dist/index.js pnpm --filter @omega/core exec vitest run src/futureagi-serve-identity.live.test.ts
 *
 * The server serves `test/fixtures/deploy-identity-serve` with FI_BASE_URL pointing at a recording stand-in
 * on 127.0.0.1, and the env a deploy gives a container (OMEGA_DEPLOY_NAME/REVISION from the image,
 * OMEGA_DEPLOY_ID/ENV and OMEGA_RUN_SOURCE from the control plane). OMEGA_DEPLOY_IDENTITY_RECEIPT=<file>
 * writes what was measured as JSON.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = process.env.OMEGA_TEST_SERVE_CLI?.trim() ?? "";
const live = CLI !== "";
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(here, "../test/fixtures/deploy-identity-serve");
const IDENTITY = {
  OMEGA_DEPLOY_ID: "dep-0123456789abcdef", OMEGA_DEPLOY_NAME: "deploy-identity", OMEGA_DEPLOY_REVISION: "1",
  OMEGA_DEPLOY_ENV: "production", OMEGA_RUN_SOURCE: "api"
};
const GRACE_MS = 1_500;

interface Span { readonly traceId: string; readonly name: string; readonly status: number; readonly attributes: Record<string, unknown> }

let recorder: Server;
let recorderUrl = "";
const bodies: string[] = [];
const receipt: { sigterm?: Record<string, unknown> } & Record<string, unknown> = {};

function spansOf(list: readonly string[]): Span[] {
  return list.flatMap((body) => {
    const parsed = JSON.parse(body) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string; name: string; status: { code: number }; attributes: Array<{ key: string; value: Record<string, unknown> }> }> }> }>;
    };
    return parsed.resourceSpans.flatMap((entry) => entry.scopeSpans.flatMap((scope) => scope.spans.map((span) => ({
      traceId: span.traceId,
      name: span.name,
      status: span.status.code,
      attributes: Object.fromEntries(span.attributes.map((item) => [item.key, Object.values(item.value)[0]]))
    }))));
  });
}

interface Served { readonly child: ChildProcess; readonly url: string; readonly token: string; readonly dir: string; readonly exited: Promise<string>; readonly log: () => string }

async function serve(extraEnv: Record<string, string> = {}): Promise<Served> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-deploy-identity-"));
  const token = randomBytes(32).toString("base64url");
  writeFileSync(path.join(dir, "token"), `${token}\n`, { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...IDENTITY, FI_API_KEY: "test-fi-api-key", FI_SECRET_KEY: "test-fi-secret-key", FI_BASE_URL: recorderUrl, ...extraEnv
  };
  const child = spawn(process.execPath, [CLI, "serve", "--project", FIXTURE, "--port", "0", "--store", path.join(dir, "store.sqlite"),
    "--token-file", path.join(dir, "token"), "--grace-ms", String(GRACE_MS)], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
  child.stderr!.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
  const exited = new Promise<string>((resolve) => child.on("exit", (code, signal) => resolve(signal ?? `code ${code}`)));
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setInterval(() => {
      const match = /URL\s+(http:\/\/\S+)/.exec(out);
      if (match) { clearInterval(timer); resolve(match[1]!.replace("0.0.0.0", "127.0.0.1")); }
    }, 50);
    void exited.then(() => { clearInterval(timer); reject(new Error(`omega serve exited: ${out}`)); });
  });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const health = await fetch(`${url}/health`).catch(() => undefined);
    if (health?.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { child, url, token, dir, exited, log: () => out };
}

async function api(served: Served, method: string, route: string, body?: unknown, background = false): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { authorization: `Bearer ${served.token}`, "content-type": "application/json", ...(background ? { prefer: "respond-async" } : {}) };
  const response = await fetch(`${served.url}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

async function stop(served: Served): Promise<string> {
  if (served.child.exitCode === null && served.child.signalCode === null) served.child.kill("SIGTERM");
  const exit = await served.exited;
  rmSync(served.dir, { recursive: true, force: true });
  return exit;
}

async function settle(predicate: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
}

beforeAll(async () => {
  if (!live) return;
  recorder = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => { bodies.push(body); response.writeHead(200).end("{}"); });
  });
  await new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", resolve));
  recorderUrl = `http://127.0.0.1:${(recorder.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (!live) return;
  await new Promise<void>((resolve) => recorder.close(() => resolve()));
  const file = process.env.OMEGA_DEPLOY_IDENTITY_RECEIPT;
  if (file) writeFileSync(file, `${JSON.stringify({ test: "futureagi-serve-identity.live", node: process.version, graceMs: GRACE_MS, ...receipt }, null, 2)}\n`);
});

describe.skipIf(!live)("omega serve traces with the deployment's identity", () => {
  it("three runs on one thread: every span stamped, one session (the thread id)", async () => {
    bodies.length = 0;
    const served = await serve();
    try {
      const thread = await api(served, "POST", "/studio/v1/threads", { entryId: "desk" });
      const runIds: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        // Without Prefer: respond-async the start answers once the run has ended.
        const run = await api(served, "POST", `/studio/v1/threads/${String(thread.id)}/runs`, { input: { question: "Where is order A-1042?" } });
        expect(run.status).toBe("succeeded");
        runIds.push(String(run.id));
      }
      await settle(() => spansOf(bodies).filter((span) => span.name === "invoke_agent desk").length >= 3);
      const spans = spansOf(bodies);
      const agents = spans.filter((span) => span.name === "invoke_agent desk");
      expect(agents).toHaveLength(3);
      for (const span of spans) {
        expect(span.attributes).toMatchObject({
          "omega.deployment.id": IDENTITY.OMEGA_DEPLOY_ID, "omega.deployment.name": IDENTITY.OMEGA_DEPLOY_NAME,
          "omega.deployment.revision": "1", "omega.deployment.environment": "production", "omega.run.source": "api",
          "session.id": String(thread.id)
        });
      }
      const tools = spans.filter((span) => span.name === "execute_tool lookup_order");
      expect(tools).toHaveLength(3);
      for (const tool of tools) expect(tool.attributes["omega.tool.read_only"]).toBe(true);
      receipt.threeRuns = { threadId: thread.id, runIds, spans: spans.length, agentSpans: agents.length, sessions: [...new Set(spans.map((span) => span.attributes["session.id"]))] };
    } finally {
      receipt.threeRunsExit = await stop(served);
    }
  }, 120_000);

  // What arrives of the interrupted run after the signal (`inFlightRunSpans`) is recorded, not asserted: on
  // this line the Studio worker exits without flushing its sinks, so nothing does; a worker that awaits
  // closeFutureAgiTracing() in its shutdown handler sends the run's agent span (partial) and its open tool span.
  it("SIGTERM with a run in flight past the grace period: records what reaches Future AGI", async () => {
    bodies.length = 0;
    const served = await serve({ DEPLOY_IDENTITY_HOLD_MS: "60000" });
    const thread = await api(served, "POST", "/studio/v1/threads", { entryId: "desk" });
    const done = await api(served, "POST", `/studio/v1/threads/${String(thread.id)}/runs`, { input: { question: "Where is order A-1042?" } });
    expect(done.status).toBe("succeeded");
    await settle(() => spansOf(bodies).some((span) => span.name === "invoke_agent desk"));
    const finished = spansOf(bodies).map((span) => span.name).sort();
    const finishedTrace = spansOf(bodies).find((span) => span.name === "invoke_agent desk")!.traceId;
    const bodiesAfterFirst = bodies.length;
    const held = await api(served, "POST", `/studio/v1/threads/${String(thread.id)}/runs`, { input: { question: "Please hold order A-1042." } }, true);
    // The run is in flight in the hold tool, past the sink's idle flush (5 to 10 s after its last event).
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const heldView = await api(served, "GET", `/studio/v1/runs/${String(held.id)}`);
    expect(heldView.status).toBe("running");
    const before = bodies.length;
    const signalledAt = Date.now();
    const exit = await stop(served);
    const stoppedMs = Date.now() - signalledAt;
    await new Promise((resolve) => setTimeout(resolve, 500));
    const label = (span: Span) => `${span.name}${span.attributes["omega.trace.partial"] === true ? " (partial)" : ""}${span.status === 0 ? " (open)" : span.status === 2 ? " (error)" : ""}`;
    // Group by trace: the finished run's trace, and every other trace (the held run's, and the workflow-level
    // traces, whose point spans leave only by the idle flush).
    const byTrace = (list: readonly Span[]) => {
      const groups: Record<string, string[]> = {};
      for (const span of list) (groups[span.traceId === finishedTrace ? "finished run's trace" : span.traceId] ??= []).push(label(span));
      for (const key of Object.keys(groups)) groups[key]!.sort();
      return groups;
    };
    const inFlight = byTrace(spansOf(bodies.slice(before)));
    receipt.sigterm = { finishedRun: finished, heldRunId: held.id, sentWhileInFlight: byTrace(spansOf(bodies.slice(bodiesAfterFirst, before))), exit, stoppedMs, inFlightRunSpans: inFlight, log: served.log().split("\n").filter((line) => line.startsWith("omega serve:")) };
    expect(finished).toContain("invoke_agent desk");
    // While the run waited, the idle flush sent its ended model call under its own trace.
    expect(Object.values(receipt.sigterm!.sentWhileInFlight as Record<string, string[]>).some((names) => names.includes("chat deploy-identity-function-deterministic"))).toBe(true);
    for (const span of spansOf(bodies)) expect(span.attributes["omega.deployment.revision"]).toBe("1");
    expect(exit).toBe("code 0");
  }, 120_000);
});
