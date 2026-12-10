import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

// A refused run analytics request says which of its two decisions refused it (`details.decision`: runs:search or
// runs:read), with the policy's own message and status, and nothing about any run. The run list keeps its plain refusal.

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-analytics-decision-token-000000000000000";
const ANALYTICS = "/studio/v1/runs/analytics?bucket=day&by=model";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const AUTH = `export const auth = {
  authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
  auth: {
    'threads:create': ({ principal }) => ({ allow: true, metadata: { owner: principal.id } }),
    'runs:search': ({ principal }) => principal.id === 'nosearch' ? { allow: false, status: 403, reason: 'Not permitted.' } : { allow: true, filter: { owner: principal.id } },
    'runs:read': ({ principal }) => principal.id === 'noread' ? { allow: false, status: 403, reason: 'Not permitted.' } : { allow: true, filter: { owner: principal.id } },
    '*': () => ({ allow: true })
  }
};`;

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-analytics-decision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), AUTH);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  // The handle says the project authenticates its own users: omega serve's banner prints its Auth line from this.
  expect(server.projectAuthentication).toBe(true);
  return async (route: string, user: string) => {
    const response = await fetch(server.url + route, { signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user } });
    return { status: response.status, body: await response.json() as unknown };
  };
}

describe("a refused run analytics request names the decision that refused it", { timeout: 90_000 }, () => {
  it("marks a runs:search refusal and a runs:read refusal, keeping the policy's message", async () => {
    const call = await serve();
    expect(await call(ANALYTICS, "nosearch")).toEqual({
      status: 403, body: { error: { code: "forbidden", message: "Not permitted.", details: { decision: "runs:search" } } }
    });
    expect(await call(ANALYTICS, "noread")).toEqual({
      status: 403, body: { error: { code: "forbidden", message: "Not permitted.", details: { decision: "runs:read" } } }
    });
    // The run list is one decision: its refusal carries no marker.
    expect(await call("/studio/v1/runs", "nosearch")).toEqual({ status: 403, body: { error: { code: "forbidden", message: "Not permitted." } } });
    expect((await call(ANALYTICS, "alice")).status).toBe(200);
  });
});
