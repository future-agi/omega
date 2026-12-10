// Prices, a run's totals and model keys through the real /studio/v1 routes (lane L3), in process, on a file-backed dev
// store, with the Studio fixture's `support-tools` entry (function model: its first call reports 32 in · 9 out
// tokens, its reply reports none; write_file waits for a person). A price you set prices the calls recorded after it,
// exactly tokens × price; the totals add up; a key given for the session is checked (a fake fetch, never the network),
// applied to the environment runs read, redacted from every body, and found in no file the server wrote.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  STUDIO_COMPONENT_SCHEMAS, studioCostPico, validateStudioJsonSchema, withStudioToken,
  type StudioInterrupt, type StudioModelCall, type StudioModelNeed, type StudioModelKeys, type StudioNodeCalls, type StudioPriceTable, type StudioRunTotals
} from "@omega/studio-protocol";
import { app as supportApp, FIRST_CALL_USAGE, OUTBOX_ENV, workflow as supportTools } from "../../fixtures/studio-fixture/entries/support-tools.js";
import { StudioSessionKeys } from "../keys/session-keys.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioSqlite } from "../store/sqlite.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { execFileChild } from "../../e2e/run-child.js";

const TOKEN = "studio_unit_test_token_costs_00000000000000";
const MODEL = "support-tools-function-deterministic";
const SECRET = "AIza-l3-session-key-that-must-reach-no-file-0042";
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const fetchWith: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A provider stand-in: answers the key check with `status`, and records that it was asked. */
function provider(status: number) {
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => { asked.push(String(input)); return new Response("{}", { status }); };
  return { fetch, asked };
}

async function start(check = provider(200)) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-costs-"));
  const previous = process.env[OUTBOX_ENV];
  process.env[OUTBOX_ENV] = path.join(dir, "outbox");
  const env: NodeJS.ProcessEnv = {};
  const sessionKeys = new StudioSessionKeys({ env, check: { fetch: check.fetch } });
  const project: StudioProject = {
    name: "costs-unit", root: dir, source: "manifest", secretValues: [],
    entries: [
      {
        id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
        body: {
          workflow: supportTools.workflow, agents: [], tools: [],
          fixture: { workflow: supportTools.workflow, app: supportApp(studioRuntimeHooks()), definition: supportTools }
        }
      },
      {
        // Declared only (not runnable here): an agent on Vertex, and a label that holds the session key to prove redaction.
        id: "vertex-agent", kind: "agent", label: `Echoes ${SECRET}`, source: { module: "./entries/vertex.ts", export: "agent" },
        body: { agent: { id: "v", model: "vertex:gemini-3.5-flash", instructions: "" } as never, agents: [], tools: [] }
      }
    ]
  };
  const store = path.join(dir, ".omega", "studio", "studio.sqlite");
  const devStore = await StudioDevStore.open({ location: store });
  const server = await startStudioServer({ token: TOKEN, project, devStore, sessionKeys });
  cleanups.push(async () => {
    await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = previous;
  });
  return { server, dir, store, env, check };
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetchWith(server.url + route, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  return { status: response.status, text, body: (text === "" ? undefined : JSON.parse(text)) as T };
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const until = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const shapeOf = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const full = path.join(dir, item.name);
    return item.isDirectory() ? filesUnder(full) : [full];
  });
}

async function sqliteText(file: string): Promise<string> {
  const db = await openStudioSqlite(file);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
    return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM "${table}"`).all())).join("\n");
  } finally { db.close(); }
}

describe("prices and run totals through the routes", () => {
  it("a price you set prices the next run's calls exactly; the totals add up and say which call is unpriced and why", async () => {
    const { server, dir, store } = await start();
    const before = await call<StudioPriceTable>(server, "GET", "/studio/v1/prices");
    expect(before.body.prices.map((row) => [row.model, row.source])).toContainEqual(["vertex:gemini-3.5-flash", "built-in"]);
    const set = await call<StudioPriceTable>(server, "PUT", `/studio/v1/prices/${encodeURIComponent(MODEL)}`, { inputPerMillionUsd: 3, outputPerMillionUsd: 15 });
    expect(set.status).toBe(200);
    expect(shapeOf("StudioPriceTable", set.body)).toEqual([]);
    expect(set.body.prices[0]).toMatchObject({ model: MODEL, source: "you", inputPerMillionUsd: 3, outputPerMillionUsd: 15 });
    expect(statSync(path.join(dir, ".omega", "studio", "prices.json")).mode & 0o777).toBe(0o600);

    const started = await call(server, "POST", "/studio/v1/runs", { entry: "support-tools", input: { note: "Refund?", file: "t.txt" } },
      { prefer: "respond-async" });
    const runId = started.body.id as string;
    const pending = await poll(() => call<{ interrupts: StudioInterrupt[] }>(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
      (answer) => answer.body.interrupts.length > 0, "the write_file approval");
    await new Promise((resolve) => setTimeout(resolve, 400)); // a person reads the card for 0.4 s
    // While write_file waits for a person, the step it waits in says so, as the run does.
    const waiting = (await call<StudioRunTotals>(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`)).body;
    expect(waiting.status).toBe("waiting");
    expect(waiting.steps.find((row) => row.nodeId === "assist" && row.endedAt === null)?.status).toBe("waiting");
    await call(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(pending.body.interrupts[0]!.id)}/resolve`, { decision: "approve" });
    const totals = await poll(() => call<StudioRunTotals>(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`),
      (answer) => !answer.body.live, "the run's end");
    expect(shapeOf("StudioRunTotals", totals.body)).toEqual([]);

    // 32 input tokens at $3/M and 9 generated at $15/M: 96 + 135 = 231 micro-dollars.
    const calls = await call<StudioNodeCalls>(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/calls?nodeId=assist`);
    const models = calls.body.calls.filter((row) => row.kind === "model").map((row) => row.call as StudioModelCall);
    expect(models.map((item) => item.costUsd)).toEqual([(FIRST_CALL_USAGE.inputTokens * 3 + FIRST_CALL_USAGE.outputTokens * 15) / 1e6, null]);
    const t = totals.body;
    expect(t).toMatchObject({
      status: "succeeded", modelCalls: 2, toolCalls: 3, models: [MODEL], waits: 1,
      tokens: { input: 32, output: 9, reasoning: 0, total: 41, reportedCalls: 1 },
      cost: { usd: 0.000231, pricedCalls: 1, unpriced: [{ model: MODEL, calls: 1, reason: "no-usage", pricedNow: true }] }
    });
    expect(t.humanWaitMs).toBeGreaterThanOrEqual(400);
    expect(t.agentMs + t.humanWaitMs + t.idleMs).toBe(t.wallMs);
    expect(t.steps.reduce((sum, row) => sum + row.modelCalls, 0)).toBe(t.modelCalls);
    expect(t.steps.reduce((sum, row) => sum + row.toolCalls, 0)).toBe(t.toolCalls);
    expect(t.steps.reduce((sum, row) => sum + studioCostPico(row.cost.usd ?? 0), 0)).toBe(studioCostPico(t.cost.usd!));
    expect(t.steps.find((row) => row.nodeId === "assist")?.humanWaitMs).toBe(t.humanWaitMs);

    // The price applies from when it was set: the recorded cost stays when it changes.
    await call(server, "PUT", `/studio/v1/prices/${encodeURIComponent(MODEL)}`, { inputPerMillionUsd: 100, outputPerMillionUsd: 100 });
    expect((await call<StudioRunTotals>(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`)).body.cost.usd).toBe(0.000231);
    expect((await call(server, "PUT", `/studio/v1/prices/${encodeURIComponent(MODEL)}`, { inputPerMillionUsd: "3" })).status).toBe(400);
    expect((await call(server, "DELETE", `/studio/v1/prices/${encodeURIComponent(MODEL)}`)).status).toBe(200);
    expect((await call(server, "DELETE", `/studio/v1/prices/${encodeURIComponent(MODEL)}`)).status).toBe(404);
    // Each price write has a receipt in words, like every other write.
    const summaries = (await call<{ receipts: Array<{ operationId: string; summary: string }> }>(server, "GET", "/studio/v1/receipts")).body.receipts
      .filter((receipt) => receipt.operationId === "setPrice" || receipt.operationId === "removePrice").map((receipt) => receipt.summary);
    expect(summaries).toEqual(expect.arrayContaining([
      `Set your price for ${MODEL}: $3 in, $15 out per million tokens`, `Set your price for ${MODEL}: $100 in, $100 out per million tokens`,
      `Removed your price for ${MODEL}`
    ]));
    // A prices file that cannot be read is never overwritten, and the refusal's code says why.
    writeFileSync(path.join(dir, ".omega", "studio", "prices.json"), "{ broken");
    expect(await call(server, "PUT", `/studio/v1/prices/${encodeURIComponent(MODEL)}`, { inputPerMillionUsd: 1, outputPerMillionUsd: 1 }))
      .toMatchObject({ status: 409, body: { error: { code: "prices_file_invalid" } } });
    expect(readFileSync(path.join(dir, ".omega", "studio", "prices.json"), "utf8")).toBe("{ broken");
    expect((await call(server, "GET", "/studio/v1/runs/no-such-run/totals")).status).toBe(404);

    // A run whose event log is gone (one an older omega dev recorded) is read from the events its core record kept.
    const db = await openStudioSqlite(store);
    try { db.prepare("DELETE FROM studio_run_events WHERE run_id = ?").run(runId); } finally { db.close(); }
    const fromRecord = (await call<StudioRunTotals>(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`)).body;
    expect(fromRecord.wallMs).toBeGreaterThan(0);
    expect(fromRecord.steps.map((row) => row.nodeId)).toEqual(t.steps.map((row) => row.nodeId));
    expect([fromRecord.modelCalls, fromRecord.cost.usd]).toEqual([t.modelCalls, t.cost.usd]);
  }, 30_000);
});

describe("model keys through the routes", () => {
  it("an entry's need, a key checked and kept for the session, redacted everywhere and found in no file", async () => {
    const { server, dir, store, env, check } = await start();
    const need = await call<StudioModelNeed>(server, "GET", "/studio/v1/entries/vertex-agent/model-need");
    expect(need.body).toMatchObject({ model: "vertex:gemini-3.5-flash", ready: false, provider: { id: "vertex" }, setupNeedsRestart: true });
    expect(shapeOf("StudioModelNeed", need.body)).toEqual([]);
    expect((await call<StudioModelNeed>(server, "GET", "/studio/v1/entries/support-tools/model-need")).body).toMatchObject({ model: null, ready: true });
    expect((await call(server, "GET", "/studio/v1/entries/no-such/model-need")).status).toBe(404);

    const given = await call(server, "POST", "/studio/v1/model-keys", { provider: "google", key: SECRET });
    expect(given).toMatchObject({ status: 200, body: { provider: "google", kept: true, checked: true, variable: "GEMINI_API_KEY" } });
    expect(check.asked).toEqual(["https://generativelanguage.googleapis.com/v1beta/openai/models"]);
    expect(env.GEMINI_API_KEY).toBe(SECRET);
    const keys = await call<StudioModelKeys>(server, "GET", "/studio/v1/model-keys");
    expect(keys.body.providers.find((item) => item.id === "google")?.source).toBe("session");
    expect(shapeOf("StudioModelKeys", keys.body)).toEqual([]);

    // A body that would hold the key (this entry's label) has it replaced.
    const entries = await call(server, "GET", "/studio/v1/entries");
    expect(entries.text).not.toContain(SECRET);
    expect(entries.text).toContain("Echoes ");
    const receipts = await call(server, "GET", "/studio/v1/receipts");
    expect(receipts.text).toContain("Gave omega dev a google key for this session");
    expect(receipts.text).not.toContain(SECRET);

    expect((await call(server, "DELETE", "/studio/v1/model-keys/google")).status).toBe(200);
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect((await call(server, "DELETE", "/studio/v1/model-keys/nobody")).status).toBe(404);
    await server.close();
    for (const file of filesUnder(dir)) expect(readFileSync(file).includes(SECRET), file).toBe(false);
    expect(existsSync(store)).toBe(true);
    expect(await sqliteText(store)).not.toContain(SECRET);
  });

  it("a key the provider refuses is not kept (422 key_refused, never the API's own 401); one it could not be reached for is kept (503)", async () => {
    const refused = await start(provider(401));
    const answer = await call(refused.server, "POST", "/studio/v1/model-keys", { provider: "openai", key: SECRET });
    expect(answer).toMatchObject({ status: 422, body: { error: { code: "key_refused", message: "OpenAI refused this key (401)." } } });
    expect(shapeOf("StudioErrorBody", answer.body)).toEqual([]);
    expect(answer.text).not.toContain(SECRET);
    expect(refused.env.OPENAI_API_KEY).toBeUndefined();
    const busy = await start(provider(503));
    const kept = await call(busy.server, "POST", "/studio/v1/model-keys", { provider: "openai", key: SECRET });
    expect(kept).toMatchObject({ status: 503, body: { error: { code: "provider_unreachable", details: { variable: "OPENAI_API_KEY" } } } });
    expect(busy.env.OPENAI_API_KEY).toBe(SECRET);
    expect((await call(busy.server, "POST", "/studio/v1/model-keys", { provider: "nobody", key: SECRET })).status).toBe(404);
    expect((await call(busy.server, "POST", "/studio/v1/model-keys", { provider: "openai" })).status).toBe(400);
  });

  it.skipIf(process.platform === "win32")("a Vertex path to a FIFO is refused at once, and the server answers everyone meanwhile", async () => {
    const { server, dir, env, check } = await start();
    const fifo = path.join(dir, "sa.fifo");
    await execFileChild("mkfifo", [fifo]);
    const begun = Date.now();
    const [given, info] = await Promise.all([
      call(server, "POST", "/studio/v1/model-keys", { provider: "vertex", key: fifo }),
      call(server, "GET", "/studio/v1/info")
    ]);
    expect(given).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field: "key", provider: "vertex" } } } });
    expect(given.body.error.message).toBe("That path is not a file; give the path of a service-account key file (.json).");
    expect(info.status).toBe(200);
    expect((await call(server, "GET", "/studio/v1/info")).status).toBe(200);
    expect(Date.now() - begun).toBeLessThan(2_000);
    expect(check.asked).toEqual([]);
    expect(env.OMEGA_VERTEX_CREDS).toBeUndefined();
  });
});
