// fi-security bars on price edits under omega serve (money): setPrice and removePrice are the distinct prices:write
// action, deny by default. With no handler on a non-loopback bind they answer 403 with a one-line setup hint; a deny
// is 403 and writes nothing; an allow is 200 and leaves one audit row (actor, model, old -> new). The real agent
// server (front server, Studio, worker process) on the serve fixture.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const MODEL = "serve-price-bars:model";
const ROUTE = `/studio/v1/prices/${encodeURIComponent(MODEL)}`;
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function start(options: { host?: string; auth?: ServeAuthHandlers }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-price-bars-"));
  const token = mintServeToken();
  const handle: AgentServerHandle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "serve.sqlite"), ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.auth === undefined ? {} : { auth: options.auth })
  });
  cleanups.push(async () => { await handle.close(); await rm(dir, { recursive: true, force: true }); });
  const call = async (method: string, route: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    let parsed: any; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
  };
  return { dir, call };
}

const RATES = { inputPerMillionUsd: 1.5, outputPerMillionUsd: 3 };

describe("price edits under omega serve (fi-security money bars)", () => {
  it("with no auth handler on a non-loopback serve, PUT and DELETE answer 403 with a one-line setup hint and write nothing", async () => {
    const { dir, call } = await start({ host: "0.0.0.0" });
    for (const [method, body] of [["PUT", RATES], ["DELETE", undefined]] as const) {
      const answer = await call(method, ROUTE, body);
      expect(answer.status, method).toBe(403);
      expect(answer.body?.error?.code, method).toBe("forbidden");
      expect(String(answer.body?.error?.message), method).toMatch(/prices:write/);
      expect(String(answer.body?.error?.message), method).not.toContain("\n");
    }
    expect(existsSync(path.join(dir, "prices.json"))).toBe(false);
    // Reading the table is a read: not affected.
    expect((await call("GET", "/studio/v1/prices")).status).toBe(200);
  }, 60_000);

  it("a `*` allow handler does not grant price writes on a non-loopback serve: 403 with the hint, nothing written", async () => {
    const { dir, call } = await start({ host: "0.0.0.0", auth: { "*": () => ({ allow: true }) } });
    for (const [method, body] of [["PUT", RATES], ["DELETE", undefined]] as const) {
      const answer = await call(method, ROUTE, body);
      expect(answer.status, method).toBe(403);
      expect(String(answer.body?.error?.message), method).toMatch(/prices:write/);
    }
    expect(existsSync(path.join(dir, "prices.json"))).toBe(false);
    // Everything else the `*` handler allows still works.
    expect((await call("GET", "/studio/v1/prices")).status).toBe(200);
  }, 60_000);

  it("a prices:write handler that denies answers 403 with its reason and writes nothing, even beside an allow-all", async () => {
    const { dir, call } = await start({ host: "0.0.0.0", auth: { "*": () => ({ allow: true }), "prices:write": () => ({ allow: false, status: 403, reason: "prices are read-only here" }) } });
    const answer = await call("PUT", ROUTE, RATES);
    expect(answer.status).toBe(403);
    expect(String(answer.body?.error?.message)).toContain("prices are read-only here");
    expect(existsSync(path.join(dir, "prices.json"))).toBe(false);
  }, 60_000);

  it("a prices:write handler that allows answers 200 and leaves an audit row per change: actor, model, old -> new", async () => {
    const { call } = await start({ host: "0.0.0.0", auth: { "prices:write": () => ({ allow: true }) } });
    expect((await call("PUT", ROUTE, RATES)).status).toBe(200);
    expect((await call("PUT", ROUTE, { inputPerMillionUsd: 2, outputPerMillionUsd: 4 })).status).toBe(200);
    expect((await call("DELETE", ROUTE)).status).toBe(200);
    const receipts = (await call("GET", "/studio/v1/receipts")).body.receipts as Array<Record<string, any>>;
    const rows = receipts.filter((row) => Object.hasOwn(row, "operationId") && (row.operationId === "setPrice" || row.operationId === "removePrice"))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(typeof row.actor).toBe("string");
      expect(row.actor.length).toBeGreaterThan(0);
      expect(row.detail.model).toBe(MODEL);
    }
    expect(rows.map((row) => [row.detail.previous, row.detail.next])).toEqual([
      [null, RATES],
      [RATES, { inputPerMillionUsd: 2, outputPerMillionUsd: 4 }],
      [{ inputPerMillionUsd: 2, outputPerMillionUsd: 4 }, null]
    ]);
  }, 60_000);

  it("a prices (resource) handler decides price writes too, beside a `*` handler that does not", async () => {
    const { call } = await start({ host: "0.0.0.0", auth: { "*": () => ({ allow: true }), prices: () => ({ allow: true }) } });
    expect((await call("PUT", ROUTE, RATES)).status).toBe(200);
    expect((await call("DELETE", ROUTE)).status).toBe(200);
  }, 60_000);

  it("on a loopback serve with only a `*` handler, price edits are still allowed (no price handler, loopback)", async () => {
    const { call } = await start({ auth: { "*": () => ({ allow: true }) } });
    expect((await call("PUT", ROUTE, RATES)).status).toBe(200);
    expect((await call("DELETE", ROUTE)).status).toBe(200);
  }, 60_000);

  it("on a loopback serve with no handler, price edits are allowed (the deployment is its operator's own machine)", async () => {
    const { call } = await start({});
    expect((await call("PUT", ROUTE, RATES)).status).toBe(200);
    expect((await call("DELETE", ROUTE)).status).toBe(200);
  }, 60_000);
});

describe("the no-handler loopback allowance on price edits is decided per request (fi-security binding bars)", () => {
  it("a plain loopback peer on a loopback bind with no forwarding headers is allowed", async () => {
    const { call } = await start({ host: "127.0.0.1" });
    expect((await call("PUT", ROUTE, RATES)).status).toBe(200);
    expect((await call("DELETE", ROUTE)).status).toBe(200);
  }, 60_000);

  it("a loopback peer with X-Forwarded-For is refused (403)", async () => {
    const { dir, call } = await start({});
    const answer = await call("PUT", ROUTE, RATES, { "x-forwarded-for": "203.0.113.9" });
    expect(answer.status).toBe(403);
    expect(String(answer.body?.error?.message)).toMatch(/prices:write/);
    expect(existsSync(path.join(dir, "prices.json"))).toBe(false);
  }, 60_000);

  it.each([["Forwarded", "for=203.0.113.9"], ["X-Forwarded-For", "203.0.113.9"], ["X-Forwarded-Host", "example.com"], ["X-Real-IP", "203.0.113.9"], ["Via", "1.1 proxy"], ["X-Real-IP", ""]])(
    "a loopback peer with %s: %j is refused (403), for PUT and DELETE", async (name, value) => {
      const { dir, call } = await start({});
      for (const [method, body] of [["PUT", RATES], ["DELETE", undefined]] as const) {
        expect((await call(method, ROUTE, body, { [name]: value })).status, method).toBe(403);
      }
      expect(existsSync(path.join(dir, "prices.json"))).toBe(false);
      // The same request without the header is allowed on this loopback bind.
      expect((await call("PUT", ROUTE, RATES)).status).toBe(200);
    }, 60_000);

  it("a loopback peer on a 0.0.0.0 bind is refused (403)", async () => {
    const { dir, call } = await start({ host: "0.0.0.0" });
    expect((await call("PUT", ROUTE, RATES)).status).toBe(403);
    expect(existsSync(path.join(dir, "prices.json"))).toBe(false);
  }, 60_000);

  it("a prices:write handler still decides, with or without forwarding headers", async () => {
    const { call } = await start({ auth: { "prices:write": () => ({ allow: true }) } });
    expect((await call("PUT", ROUTE, RATES, { "x-forwarded-for": "203.0.113.9" })).status).toBe(200);
  }, 60_000);
});
