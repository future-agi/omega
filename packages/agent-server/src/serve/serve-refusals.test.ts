// What `omega serve` answers in token mode, operation by operation (a launch bug):
// a deployed agent's runtime operations (interrupts, receipts, traces, totals, the change
// stream) answer, and the operator-only Studio operations (node source, model keys, Try this call, deploy, samples)
// answer the operator (serve-operator-only.test.ts holds the app-user refusals). /info advertises those
// features, and an operation that resumes or starts a run is one the drain refuses. The real agent server (front
// server, Studio, worker process) on the serve fixture.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { startsRun } from "./front-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let dir: string;
let handle: AgentServerHandle;
let token: string;
/** A made-up OpenAI key in the deployment's environment: no response may carry it, or any part of it. */
const ENV_KEY = ["sk", "serve", "status", "not-a-real-key-0123456789abcdef"].join("-");

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-serve-refusals-"));
  token = mintServeToken();
  // An explicit allow-all handler: a refusal must not depend on there being no handler.
  handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "serve.sqlite"), env: { ...process.env, OPENAI_API_KEY: ENV_KEY },
    auth: { "*": () => ({ allow: true }) }
  });
}, 60_000);
afterAll(async () => { await handle?.close(); await rm(dir, { recursive: true, force: true }); });

async function call(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(handle.url + route, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

describe("omega serve in token mode", () => {
  it("answers a deployed agent's runtime operations: interrupts, receipts, prices read, a run's totals", async () => {
    expect((await call("GET", "/studio/v1/interrupts")).status).toBe(200);
    expect((await call("GET", "/studio/v1/receipts")).status).toBe(200);
    expect((await call("POST", "/studio/v1/receipts/verify")).status).toBe(200);
    expect((await call("GET", "/studio/v1/prices")).status).toBe(200);
    // Reaching Studio, not refused at the front: a run that does not exist is its 404.
    expect((await call("GET", "/studio/v1/runs/no-such-run/totals")).status).toBe(404);
    expect((await call("GET", "/studio/v1/runs/no-such-run/trace-tree")).status).toBe(404);
    expect((await call("GET", "/studio/v1/interrupts/no-such-interrupt")).status).toBe(404);
  }, 30_000);

  it("sets and removes a model price under serve: PUT and DELETE /studio/v1/prices/{model} answer 200, kept beside the store, not in the project", async () => {
    const model = "serve-price-check:model";
    const route = `/studio/v1/prices/${encodeURIComponent(model)}`;
    const rowOf = (body: any) => (body.prices as Array<Record<string, unknown>>).find((row) => Object.hasOwn(row, "model") && row.model === model);
    const put = await call("PUT", route, { inputPerMillionUsd: 1.5, outputPerMillionUsd: 3 });
    expect(put.status).toBe(200);
    expect(rowOf(put.body)).toMatchObject({ source: "you", inputPerMillionUsd: 1.5, outputPerMillionUsd: 3 });
    expect(rowOf((await call("GET", "/studio/v1/prices")).body)).toMatchObject({ source: "you", inputPerMillionUsd: 1.5, outputPerMillionUsd: 3 });
    expect(existsSync(path.join(dir, "prices.json"))).toBe(true);
    expect(existsSync(path.join(FIXTURE, ".omega", "studio", "prices.json"))).toBe(false);
    const removed = await call("DELETE", route);
    expect(removed.status).toBe(200);
    expect(rowOf(removed.body)).toBeUndefined();
    const again = await call("DELETE", route);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe("not_found");
  }, 30_000);

  it("answers every operator-only Studio operation to the operator: never the front's 403, whatever the handlers say", async () => {
    const reached: Array<[string, string, unknown?]> = [
      ["POST", "/studio/v1/model-keys", { provider: "no-such-provider", key: "not-a-key" }],
      ["DELETE", "/studio/v1/model-keys/no-such-provider"],
      ["GET", "/studio/v1/runs/no-such-run/calls/no-such-call/try"],
      ["POST", "/studio/v1/runs/no-such-run/calls/no-such-call/try", {}],
      ["GET", "/studio/v1/samples"],
      ["GET", "/studio/v1/entries/greet/nodes/greeter/source"],
      ["POST", "/studio/v1/entries/greet/nodes/greeter/source/undo", { hash: "0".repeat(64) }]
    ];
    for (const [method, route, body] of reached) {
      const answer = await call(method, route, body);
      expect(answer.status, `${method} ${route}`).not.toBe(403);
      expect(answer.body?.error?.code, `${method} ${route}`).not.toBe("forbidden");
    }
  }, 30_000);

  it("serve allows getModelKeys and getEntryModelNeed, and setModelKey/forgetModelKey reach Studio for the operator", async () => {
    const keys = await call("GET", "/studio/v1/model-keys");
    expect(keys.status).toBe(200);
    expect(keys.body.providers.find((item: { id: string }) => item.id === "openai")).toMatchObject({ source: "environment" });
    const need = await call("GET", "/studio/v1/entries/greet/model-need");
    expect(need.status).toBe(200);
    expect(need.body).toMatchObject({ entryId: "greet" });
    for (const [method, route, body] of [
      ["POST", "/studio/v1/model-keys", { provider: "no-such-provider", key: "not-a-key" }], ["DELETE", "/studio/v1/model-keys/no-such-provider", undefined]
    ] as const) {
      const answer = await call(method, route, body);
      expect(answer.status, `${method} ${route}`).toBe(404);
      expect(answer.body?.error?.code, `${method} ${route}`).toBe("not_found");
    }
  }, 30_000);

  it("no key material in the serve response", async () => {
    const keys = await call("GET", "/studio/v1/model-keys");
    const need = await call("GET", "/studio/v1/entries/greet/model-need");
    expect([keys.status, need.status]).toEqual([200, 200]);
    for (const answer of [keys, need]) {
      const text = JSON.stringify(answer.body);
      // Not the key, nor its first or last characters, nor its length.
      expect(text).not.toContain(ENV_KEY);
      expect(text).not.toContain(ENV_KEY.slice(0, 12));
      expect(text).not.toContain(ENV_KEY.slice(-8));
      expect(text).not.toMatch(new RegExp(`\\b${ENV_KEY.length}\\b`));
    }
    // Status and names only: a provider row's own fields, and a variable's, are these and no others.
    for (const provider of keys.body.providers as Array<Record<string, unknown>>) {
      expect(Object.keys(provider).sort()).toEqual(["credential", "id", "keyLabel", "name", "prefixes", "source", "variables"]);
      for (const variable of provider.variables as Array<Record<string, unknown>>) expect(Object.keys(variable).sort()).toEqual(["name", "set"]);
    }
  }, 30_000);

  it("advertises the operator's features in /info, and the runtime ones; deploy is not offered from inside a deployment", async () => {
    const info = await call("GET", "/studio/v1/info");
    const capabilities = info.body.capabilities as string[];
    expect(capabilities).not.toContain("source-edit");
    for (const feature of ["model-keys", "samples", "interrupts", "receipts", "prices", "trace", "run-totals"]) expect(capabilities, feature).toContain(feature);
    expect(capabilities).not.toContain("deploy");
  }, 30_000);

  it("documents an operator-only operation on /docs as offered: its success row, and the sentence saying who may call it", async () => {
    const page = await (await fetch(`${handle.url}/docs`)).text();
    const article = /<article class="op" id="op-setModelKey">([\s\S]*?)<\/article>/.exec(page)?.[1] ?? "";
    expect(article).toContain("Under omega serve only the deployment&#39;s operator can call this; app users get 403.".replace("&#39;", "'")) ;
    expect(article).toMatch(/<td>200<\/td>/);
    expect(article).not.toContain("omega serve refuses this dev-time Studio operation");
    const offered = /<article class="op" id="op-listInterrupts">([\s\S]*?)<\/article>/.exec(page)?.[1] ?? "";
    expect(offered).toMatch(/<td>200<\/td>/);
  }, 30_000);

  it("counts resolving an interrupt and forking a run as starting a run, which a draining server refuses", () => {
    expect(startsRun("POST", "/studio/v1/interrupts/i-1/resolve")).toBe(true);
    expect(startsRun("POST", "/studio/v1/runs/r-1/fork")).toBe(true);
    expect(startsRun("GET", "/studio/v1/interrupts")).toBe(false);
    expect(startsRun("POST", "/studio/v1/threads/t-1/copy")).toBe(false);
  });
});
