// The public share link in a browser: a read-only page rendered on the server, and the public JSON without thread,
// trace or run identifiers. Deterministic fixture runs; no model is involved.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { publicRun } from "./public-run.js";
import { renderSharedPage, SHARED_PAGE_CSP } from "./page.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const BROWSER = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-share-page-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(async () => { await server.close(); store.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const run = await api.run({ entry: "router", input: { question: "Which lane?" } });
  const call = (method: string, route: string, body?: unknown) => fetch(server.url + route, withStudioToken(server.token, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  const created = await (await call("POST", `/studio/v1/runs/${encodeURIComponent(run.id)}/share`, {})).json() as { share: { token: string } };
  const read = (headers: Record<string, string> = {}, token = created.share.token) => fetch(`${server.url}/studio/v1/shared/${token}`, { headers });
  return { run, call, read, token: created.share.token, root: `/studio/v1/runs/${encodeURIComponent(run.id)}/share` };
}

describe("run share page", () => {
  it("answers a browser with a readable page: the question, the answer, the steps and the dates, and no ids or JSON", async () => {
    const f = await start();
    const response = await f.read(BROWSER);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html; charset=utf-8/);
    expect(response.headers.get("vary")?.toLowerCase()).toContain("accept");
    const html = await response.text();
    expect(html).toContain("Which lane?");
    expect(html).toMatch(/fast/);
    expect(html).toMatch(/Shared on/);
    expect(html).toMatch(/expires/i);
    expect(html).toMatch(/Steps/);
    expect(html).not.toContain(f.run.id);
    expect(html).not.toMatch(/(?:run|trace|thread|session|workflow_run)_[0-9a-f]{8}-/);
    expect(html).not.toMatch(/traceId|threadId|runId|sessionId|"protocol"|studio-run-share/);
    expect(html).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
    expect(html.trim().startsWith("{")).toBe(false);
  }, 30_000);

  it("carries a strict CSP that allows no script, the no-store and noindex headers, and no framing", async () => {
    const f = await start();
    const response = await f.read(BROWSER);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toBe(SHARED_PAGE_CSP);
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).not.toMatch(/script-src|unsafe-eval|unsafe-inline/);
    expect(csp).toMatch(/frame-ancestors 'none'/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    await response.text();
  }, 30_000);

  it("keeps the JSON answer for a client that does not ask for a page, with no run, thread or trace ids", async () => {
    const f = await start();
    for (const headers of [{}, { accept: "application/json" }, { accept: "*/*" }]) {
      const response = await f.read(headers);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^application\/json/);
      const text = await response.text();
      const body = JSON.parse(text) as { protocol: string; run: Record<string, unknown>; sharedAt: string; expiresAt: string };
      expect(body.protocol).toBe("studio-run-share/1");
      expect(Object.hasOwn(body.run, "runId")).toBe(false);
      expect(text).not.toContain(f.run.id);
      expect(text).not.toMatch(/"(?:traceId|threadId|sessionId|workflowRunId|childRunId|runId)"/);
      expect(text).not.toMatch(/(?:run|trace|thread|session|workflow_run)_[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(text).toContain("Which lane?");
      expect(body.run).toMatchObject({ status: "succeeded", nodes: expect.any(Array) });
    }
  }, 30_000);

  it("says This link has expired or was revoked, as a page with status 404, for a revoked or unknown link", async () => {
    const f = await start();
    expect((await f.call("DELETE", f.root)).status).toBe(200);
    for (const token of [f.token, "Z".repeat(43)]) {
      const response = await f.read(BROWSER, token);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      expect(response.headers.get("content-security-policy")).toBe(SHARED_PAGE_CSP);
      expect(await response.text()).toContain("This link has expired or was revoked");
    }
    const json = await f.read({ accept: "application/json" }, f.token);
    expect(json.status).toBe(404);
    expect(await json.json()).toMatchObject({ error: { code: "not_found" } });
  }, 30_000);
});

describe("run share: sharing switched off", () => {
  it("says sharing is turned off on this server, never route not found", async () => {
    const f = await start();
    const before = process.env.OMEGA_SERVE_RUN_SHARE;
    process.env.OMEGA_SERVE_RUN_SHARE = "off";
    try {
      for (const [method, route] of [["POST", f.root], ["GET", f.root], ["GET", `${f.root}s`], ["DELETE", f.root]] as const) {
        const response = await f.call(method, route, method === "POST" ? {} : undefined);
        expect(response.status).toBe(404);
        const body = await response.json() as { error: { code: string; message: string } };
        expect(body.error.code).toBe("share_disabled");
        expect(body.error.message).toBe("Sharing is turned off on this server.");
        expect(body.error.message).not.toMatch(/route not found/i);
      }
      const page = await f.read(BROWSER);
      expect(page.status).toBe(404);
      expect(await page.text()).toContain("This link has expired or was revoked");
    } finally {
      if (before === undefined) delete process.env.OMEGA_SERVE_RUN_SHARE; else process.env.OMEGA_SERVE_RUN_SHARE = before;
    }
  }, 30_000);
});

describe("renderSharedPage", () => {
  const tree = (question: string, answer: unknown) => ({
    status: "succeeded", live: false, contentLane: "local", throughSeq: 3, startedAt: "2026-11-22T10:00:00.000Z", endedAt: "2026-11-22T10:00:02.000Z",
    wallMs: 2000, agentMs: 2000, humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: 0,
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] },
    nodes: [
      { kind: "step", id: "step:input:1", parentId: null, nodeId: "input", occurrence: 1, status: "succeeded", startedAt: null, endedAt: null, offsetMs: 0, durationMs: 4, nodeKind: "input", input: { question }, output: { question }, error: null },
      { kind: "step", id: "step:final:1", parentId: null, nodeId: "final", occurrence: 1, status: "succeeded", startedAt: null, endedAt: null, offsetMs: 5, durationMs: 4, nodeKind: "output", input: answer, output: answer, error: null }
    ]
  });
  const page = (value: unknown) => renderSharedPage({ run: value as never, sharedAt: "2026-11-22T10:00:00.000Z", expiresAt: "2026-12-22T10:00:00.000Z" });

  it("escapes markup in what a run said, so a prompt cannot run script in the page", () => {
    const html = page(tree('<script>alert(1)</script><img src=x onerror=alert(2)>', { content: '"><svg onload=alert(3)>' }));
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<svg onload");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("states both dates and shows a failed step's error in words", () => {
    const failed = tree("Q", { content: "A" });
    (failed.nodes[1] as Record<string, unknown>).status = "failed";
    (failed.nodes[1] as Record<string, unknown>).error = "The tool timed out";
    (failed as Record<string, unknown>).status = "failed";
    const html = page(failed);
    expect(html).toContain("The tool timed out");
    expect(html).toMatch(/Shared on 22 Nov 2026/);
    expect(html).toMatch(/expires on 22 Dec 2026/i);
  });

  it("drops identifier fields from the public value", () => {
    const value = publicRun({
      runId: "workflow_run_x", status: "succeeded",
      nodes: [{ kind: "tool", id: "tool:a", childRunId: "run_1", call: { traceId: "trace_9", name: "lookup", threadId: "thread_1" } },
        { kind: "step", id: "step:a:1", output: { id: "run_7bd89e9c-d9f7-4a97-ab78-8af03a243b71", sessionId: "session_1", traceId: "trace_1", workflowRunId: "workflow_run_2", content: "hi" } }]
    }) as { nodes: Array<Record<string, unknown>> };
    expect(JSON.stringify(value)).not.toMatch(/runId|traceId|threadId|sessionId|workflowRunId|childRunId|trace_|run_1|7bd89e9c/);
    expect(JSON.stringify(value)).toContain("lookup");
    expect(JSON.stringify(value)).toContain("hi");
  });
});
