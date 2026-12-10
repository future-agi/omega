// Adversarial regression tests for Report 07 P0-1 (Evaluators tenant isolation through omega serve) & P1-10 serve auth.
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf, serveThreadScopeOf, STAMPING_OPERATIONS } from "./auth/actions.js";
import { authKeyValid } from "./auth/python-auth.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-evaluators-scope-auth-token-000000000";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const POLICY = `
  const EVALUATOR_WRITES = ['createEvaluator'];
  const SCOPED = ['listEvaluators', 'getEvaluator', 'getEvaluatorVersion', 'deleteEvaluator', 'cancelExperiment', 'deleteExperiment'];
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (user === 'root') return { allow: true };
      if (EVALUATOR_WRITES.includes(request.operationId)) {
        if (user === 'mallory') return { allow: true, filter: { tenant: 'alice' }, metadata: { tenant: 'bob' } };
        if (user === 'nostamp') return { allow: true, filter: { tenant: 'nostamp' } };
        return { allow: true, filter: { tenant: user }, metadata: { tenant: user } };
      }
      if (SCOPED.includes(request.operationId)) return { allow: true, filter: { tenant: user } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "evaluators-scope-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(await realpath(dir), "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, user: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "x-fixture-user": user,
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  return { call };
}

describe("P0-1 & P1-10: Serve auth action table, python-auth RESOURCES, and live multi-tenant evaluator isolation", () => {
  it("classifies evaluators and experiment cancel/delete with scope forwarding and stamping", () => {
    const filter = { tenant: "tenant-b" };
    for (const op of ["createEvaluator", "listEvaluators", "getEvaluator", "getEvaluatorVersion", "deleteEvaluator"]) {
      expect(serveThreadScopeOf(op, { allow: true, filter }), op).toEqual(filter);
    }
    expect(STAMPING_OPERATIONS).toContain("createEvaluator");

    expect(serveActionOf("cancelExperiment")).toEqual({ resource: "experiments", action: "cancel" });
    expect(serveActionOf("deleteExperiment")).toEqual({ resource: "experiments", action: "delete" });
    expect(serveThreadScopeOf("cancelExperiment", { allow: true, filter })).toEqual(filter);
    expect(serveThreadScopeOf("deleteExperiment", { allow: true, filter })).toEqual(filter);

    for (const key of ["evaluators", "evaluators:create", "evaluators:search", "evaluators:read", "evaluators:delete"]) {
      expect(authKeyValid(key), key).toBe(true);
    }
  });

  it("enforces full tenant isolation on evaluators over live omega serve (zero cross-tenant read, hijack, or delete)", { timeout: 60_000 }, async () => {
    const f = await fixture();

    // Filtered createEvaluator without matching stamp fails closed (403).
    for (const badUser of ["mallory", "nostamp"]) {
      const denied = await f.call("POST", "/studio/v1/evaluators", badUser, {
        name: "blocked-eval", judge: { kind: "workflow.status", params: { status: "succeeded" } }
      });
      expect([badUser, denied.status]).toEqual([badUser, 403]);
    }

    // Tenant A (alice) creates safety-gate.
    const createdA = await f.call("POST", "/studio/v1/evaluators", "alice", {
      name: "safety-gate",
      description: "Alice secret rubric",
      judge: { kind: "output.contains", params: { text: "alice-secret" } }
    });
    expect(createdA.status).toBe(201);

    // Tenant B (bob) cannot read, list, read version, or delete Alice's evaluator.
    expect((await f.call("GET", "/studio/v1/evaluators/safety-gate", "bob")).status).toBe(404);
    expect((await f.call("GET", "/studio/v1/evaluators/safety-gate/versions/1", "bob")).status).toBe(404);
    expect((await f.call("GET", "/studio/v1/evaluators", "bob")).json()).toEqual({ evaluators: [], total: 0 });
    expect((await f.call("DELETE", "/studio/v1/evaluators/safety-gate", "bob")).status).toBe(404);

    // Tenant B creating "safety-gate" creates an isolated v1 in Bob's scope, NOT v2 in Alice's.
    const createdB = await f.call("POST", "/studio/v1/evaluators", "bob", {
      name: "safety-gate",
      description: "Bob rubric",
      judge: { kind: "output.contains", params: { text: "" } }
    });
    expect(createdB.status).toBe(201);
    expect(createdB.json().version).toBe(1);

    // Alice's evaluator is completely untouched (still v1, Alice's rubric).
    const readA = await f.call("GET", "/studio/v1/evaluators/safety-gate", "alice");
    expect(readA.status).toBe(200);
    expect(readA.json()).toMatchObject({ version: 1, description: "Alice secret rubric" });
  });
});
