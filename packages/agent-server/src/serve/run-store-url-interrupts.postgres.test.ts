// `omega serve --run-store-url`: the interrupt routes answer from the interrupt rows in Postgres, not from the empty local
// SQLite file. Two servers share one database; what one raises the other lists and decides (the studio package's
// interrupts-run-store-url test). Here: each route answers as it does without a URL, and names no part of the URL.
// Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-interrupts-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function testing() {
  const mod = await import("@omega/studio/testing") as Record<string, unknown>;
  return { drop: mod.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void> };
}

async function serve(runStoreUrl?: string) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, ...(runStoreUrl === undefined ? {} : { runStoreUrl }) } as AgentServerOptions);
  handles.push(handle);
  return async (method: string, route: string, body?: unknown) => {
    const controller = new AbortController();
    const response = await fetch(`${handle.url}${route}`, {
      method, signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    // A stream that opened is closed after its status is read.
    const text = response.headers.get("content-type")?.includes("text/event-stream") ? (controller.abort(), "") : await response.text();
    return { status: response.status, text };
  };
}

/** Each route on a URL, with the status it answers for an interrupt no server has raised. */
const ROUTES: ReadonlyArray<readonly [string, string, string, number, unknown?]> = [
  ["list", "GET", "/studio/v1/interrupts", 200],
  ["stream", "GET", "/studio/v1/interrupts/stream", 200],
  ["read", "GET", "/studio/v1/interrupts/int-missing", 404],
  ["resolve", "POST", "/studio/v1/interrupts/int-missing/resolve", 404, { decision: "approve" }],
  ["batch resolve", "POST", "/studio/v1/interrupts/resolve", 409, { resolutions: [{ interruptId: "int-missing", decision: "approve" }] }]
];

describe.skipIf(url === undefined || url === "")("interrupt routes on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await (await testing()).drop(url!, SCHEMA); });

  for (const [name, method, route, status, body] of ROUTES) {
    it(`interrupt ${name} on a URL answers from Postgres and is not refused as unsupported`, async () => {
      const call = await serve(url!);
      const answer = await call(method, route, body);
      expect(answer.status).toBe(status);
      expect(answer.text).not.toContain("not yet supported");
      expect(answer.text).not.toContain(url!);
    });
  }

  it("interrupt list on a URL answers 200 with no interrupts when none was raised", async () => {
    const call = await serve(url!);
    const answer = await call("GET", "/studio/v1/interrupts");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ interrupts: [], pending: 0, lastEventId: null });
  });

  it("interrupt list without a URL still answers 200 from SQLite", async () => {
    const call = await serve();
    const answer = await call("GET", "/studio/v1/interrupts");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ interrupts: [], pending: 0 });
  });
});
