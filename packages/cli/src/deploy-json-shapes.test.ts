import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

// Pins the top-level `--json` keys of the `omega deploy` management subcommands that name a deployment, and the
// cross-subcommand rules: (1) a command that identifies the deployment says so as `deployment: { id, name }`;
// (2) a keyed change reports the key as top-level `idempotencyKey`. Loopback fetch only; no daemon, no network.
const BASE = "http://127.0.0.1:43125/omega", ID = "dep-0123456789abcdef", V = "omega-workspace-deployments/v1";
const ALERT_ID = "alert-01234567-89ab-cdef-0123-456789abcdef", DEP = { id: ID, name: "sample" };
const VIEW = { id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null, liveRevision: 3, urlReach: null, urlNote: null };
const DETAIL = { ...VIEW, revisions: [{ revision: 3, status: "live" }, { revision: 2, status: "superseded" }, { revision: 1, status: "superseded" }] };
const ACCEPTED = { ...DETAIL, status: "deploying", operation: { seq: 5, action: "restart", revision: 3, by: "account-1", startedAt: "2026-11-18T00:00:00.000Z", status: "deploying", message: null } };
const DOMAIN = { hostname: "app.example.com", deploymentId: ID, certificate: "none", certificateExpiresAt: null, certificateCheckedAt: null, state: "pending",
  verification: { type: "TXT", name: "_omega-challenge.app.example.com", value: "omega-verify=4f1c2b9e" } };
const START = "2026-11-18T10:00:00.000Z", END = "2026-11-18T11:00:00.000Z", HEX = "a".repeat(64);
const METRICS = { deploymentId: ID, step: 30, start: START, end: END, series: [{ metric: "cpu_usage", unit: "cores", points: [[START, 0.5]] }] };
const AUDIT = { schemaVersion: V, deploymentId: ID, name: "sample", deleted: null, events: [], integrity: { count: 0, headHash: HEX, verified: true, firstBreak: null, matchesTombstone: null } };
const RUNS = { schemaVersion: V, runs: [{ runId: "run_1", threadId: "thread_a", replica: 0, status: "succeeded", createdAt: START, updatedAt: END }], nextCursor: null };
const EVENTS = { deploymentId: ID, events: [{ at: "2026-11-18T10:00:00.000Z", kind: "start", index: 2, outcome: "applied", reason: { trigger: "load_high", inFlightPerReplica: 6.5, target: 4, min: 1, max: 4, clamped: null } }] };

const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function stub() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET", route = url.pathname.substring(new URL(BASE).pathname.length);
    const D = `/workspace/deployments/${ID}`;
    let status = 200, body: unknown;
    if (route === "/workspace/deployments") body = { deployments: [VIEW] };
    else if (route === D && method === "GET") body = DETAIL;
    else if (route === `${D}/restart` || route === `${D}/redeploy`) { status = 202; body = ACCEPTED; }
    else if (route === `${D}/domains` && method === "GET") body = { schemaVersion: V, domains: [DOMAIN] };
    else if (route === `${D}/domains` && method === "POST") { status = 201; body = { schemaVersion: V, ...DOMAIN }; }
    else if (route === `${D}/domains/app.example.com/verify`) body = { schemaVersion: V, ...DOMAIN, state: "attached", certificate: "pending", verification: undefined };
    else if (route === `${D}/domains/app.example.com` && method === "DELETE") body = { schemaVersion: V, hostname: "app.example.com", deploymentId: ID, removed: true };
    else if (route === `${D}/alerts` && method === "POST") { status = 201; body = { schemaVersion: V, id: ALERT_ID, minCalls: 20, metric: "p95_ms", threshold: 800, windowMinutes: 5 }; }
    else if (route === `${D}/alerts` && method === "GET") body = { schemaVersion: V, alerts: [] };
    else if (route === `${D}/scaling-events`) body = EVENTS;
    else if (route === `${D}/events`) body = AUDIT;
    else if (route === `${D}/metrics`) body = METRICS;
    else if (route === `${D}/runs`) body = RUNS;
    else if (route === `${D}/revisions/3/env` && method === "POST") body = DETAIL;
    else if (route === `${D}/revisions/2/rollback` && method === "POST") { status = 202; body = { ...DETAIL, status: "deploying" }; }
    else if (route === `${D}/access-token` && method === "POST") body = { ...DETAIL, accessToken: "tok-synthetic-rotated" };
    else if (route === `${D}/run-limits` && method === "PUT") body = { ...DETAIL, schemaVersion: V, request_id: `req_${"0".repeat(32)}`, revisionCount: 3, createdAt: START, updatedAt: END, operation: null, revisions: [], runLimits: JSON.parse(String(init?.body)).runLimits };
    else if (route === `${D}/source/github/webhook-secret`) body = { url: "https://hooks.example/github", secret: "whsec-1", request_id: "req-1" };
    else throw new Error(`Unexpected fixture route ${method} ${route}`);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
}
async function run(args: readonly string[]): Promise<Record<string, unknown>> {
  stub();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-shapes-")); directories.push(dir);
  const file = path.join(dir, "token"); await writeFile(file, `tok-${randomUUID()}\n`, { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand([...args, "--control-plane", BASE, "--token-file", file, "--name", "sample", "--json"],
    { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} });
  expect(err).toEqual([]);
  expect(code).toBe(0);
  return JSON.parse(out.join("\n")) as Record<string, unknown>;
}
const keys = (value: Record<string, unknown>) => Object.keys(value).sort();

describe("omega deploy --json shapes", () => {
  it("domains list: { deployment, domains }", async () => {
    const out = await run(["domains", "list"]);
    expect(keys(out)).toEqual(["deployment", "domains"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("domains add: { deployment, domain, created, idempotencyKey }", async () => {
    const out = await run(["domains", "add", "app.example.com", "--idempotency-key", "k-1"]);
    expect(keys(out)).toEqual(["created", "deployment", "domain", "idempotencyKey"]);
    expect(out.deployment).toEqual(DEP);
    expect(out.idempotencyKey).toBe("k-1");
  });
  it("domains verify: { deployment, domain }", async () => {
    const out = await run(["domains", "verify", "app.example.com"]);
    expect(keys(out)).toEqual(["deployment", "domain"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("domains remove: { deployment, hostname, removed }", async () => {
    const out = await run(["domains", "remove", "app.example.com", "--yes"]);
    expect(keys(out)).toEqual(["deployment", "hostname", "removed"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("alerts list: { deployment, alerts }", async () => {
    const out = await run(["alerts", "list"]);
    expect(keys(out)).toEqual(["alerts", "deployment"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("alerts create: { deployment, alert, created, idempotencyKey }", async () => {
    const out = await run(["alerts", "create", "--metric", "p95_ms", "--threshold", "800", "--window", "5", "--yes", "--idempotency-key", "k-2"]);
    expect(keys(out)).toEqual(["alert", "created", "deployment", "idempotencyKey"]);
    expect(out.idempotencyKey).toBe("k-2");
  });
  it("scale --events: { deployment, events }", async () => {
    const out = await run(["scale", "--events"]);
    expect(keys(out)).toEqual(["deployment", "events"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("revisions: { deployment, liveRevision, revisions }", async () => {
    const out = await run(["revisions"]);
    expect(keys(out)).toEqual(["deployment", "liveRevision", "revisions"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("restart and redeploy report a top-level idempotencyKey beside the deployment", async () => {
    const restart = await run(["restart", "--yes", "--idempotency-key", "k-3"]);
    expect(keys(restart)).toEqual(["deployment", "idempotencyKey", "restart"]);
    expect(restart.idempotencyKey).toBe((restart.restart as { idempotencyKey: string }).idempotencyKey);
    const redeploy = await run(["redeploy", "--yes", "--idempotency-key", "k-4"]);
    expect(keys(redeploy)).toEqual(["deployment", "idempotencyKey", "redeploy"]);
  });
  it("events: { deployment, schemaVersion, deleted, events, integrity }", async () => {
    const out = await run(["events"]);
    expect(keys(out)).toEqual(["deleted", "deployment", "events", "integrity", "schemaVersion"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("metrics: { deployment, start, end, step, series }", async () => {
    const out = await run(["metrics"]);
    expect(keys(out)).toEqual(["deployment", "end", "series", "start", "step"]);
    expect(out.deployment).toEqual(DEP);
  });
  it("open: { deployment, url, studioUrl }", async () => {
    const out = await run(["open", "--print"]);
    expect(keys(out)).toEqual(["deployment", "studioUrl", "url"]);
    expect(out.deployment).toEqual(DEP);
    expect(out.studioUrl).toBe("https://served.example/studio");
  });
  it("run-history: { deployment, schemaVersion, runs, nextCursor }; --all: { deployment, pages }", async () => {
    const out = await run(["run-history"]);
    expect(keys(out)).toEqual(["deployment", "nextCursor", "runs", "schemaVersion"]);
    expect(out.deployment).toEqual(DEP);
    const all = await run(["run-history", "--all"]);
    expect(keys(all)).toEqual(["deployment", "pages"]);
    expect(all.deployment).toEqual(DEP);
  });
  it("env set and unset report a top-level idempotencyKey beside the deployment", async () => {
    const set = await run(["env", "set", "ALPHA=1", "--yes", "--idempotency-key", "k-5"]);
    expect(keys(set)).toEqual(["deployment", "env", "idempotencyKey"]);
    expect(set.idempotencyKey).toBe("k-5");
    const unset = await run(["env", "unset", "ALPHA", "--yes", "--idempotency-key", "k-6"]);
    expect(keys(unset)).toEqual(["deployment", "env", "idempotencyKey"]);
    expect(unset.idempotencyKey).toBe("k-6");
    // Without --idempotency-key the CLI makes the key itself, so the result can still name it.
    const fresh = await run(["env", "set", "ALPHA=1", "--yes"]);
    expect(keys(fresh)).toEqual(["deployment", "env", "idempotencyKey"]);
    expect(fresh.idempotencyKey).toMatch(/^omega-env-[0-9a-f-]{36}$/);
  });
  it("rollback: { deployment, idempotencyKey, rollback }", async () => {
    const out = await run(["rollback", "2", "--yes"]);
    expect(keys(out)).toEqual(["deployment", "idempotencyKey", "rollback"]);
    expect(out.idempotencyKey).toMatch(/^omega-rollback-[0-9a-f-]{36}$/);
  });
  it("rotate-token: { deployment, tokenFile, crons, cronsAdvice, cronsNote, idempotencyKey }", async () => {
    const project = await mkdtemp(path.join(tmpdir(), "omega-deploy-shapes-project-")); directories.push(project);
    const out = await run(["rotate-token", "--yes", "--project", project]);
    expect(keys(out)).toEqual(["crons", "cronsAdvice", "cronsNote", "deployment", "idempotencyKey", "tokenFile"]);
    expect(out.idempotencyKey).toMatch(/^omega-rotate-token-[0-9a-f-]{36}$/);
  });
  it("run-limits set reports a top-level idempotencyKey; show has none", async () => {
    const set = await run(["run-limits", "set", "--per-replica=16", "--queue-depth=200", "--yes", "--idempotency-key", "k-7"]);
    expect(keys(set)).toEqual(["deployment", "idempotencyKey", "runLimits"]);
    expect(set.idempotencyKey).toBe("k-7");
    expect(keys(await run(["run-limits", "show"]))).toEqual(["deployment", "runLimits"]);
  });
  it("github rotate-secret: { deployment, url, secret, created, idempotencyKey, ... } with the deployment object", async () => {
    const out = await run(["github", "rotate-secret", "--yes", "--idempotency-key", "k-8"]);
    expect(out.deployment).toEqual(DEP);
    expect(out.idempotencyKey).toBe("k-8");
    expect(keys(out)).toEqual(["created", "deployment", "idempotencyKey", "replayed", "request_id", "secret", "url"]);
  });
});
