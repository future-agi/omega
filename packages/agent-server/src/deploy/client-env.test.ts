import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// Deterministic fixtures only: a fake fetch recording each request. No network.
// The change env route: POST /workspace/deployments/{id}/revisions/{revision}/env (changeWorkspaceDeploymentEnv); the
// names read: GET /workspace/deployments/{id} (GetWorkspaceDeploymentResponse, revisions[].env and revisions[].secretRefs).
const BASE = "https://cp.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const SECRET_VALUE = "plain-setting-value-never-shown";

interface Call { readonly url: string; readonly init: RequestInit }

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

const VIEW = {
  id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null, urlReach: "network",
  urlNote: null, kind: "project", liveRevision: 3, revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z"
};

function revision(number: number, status: string, env: Record<string, string>, secretRefs: string[]) {
  return { revision: number, status, message: null, changeMessage: null, createdAt: "2026-11-01T00:00:00.000Z", env, secretRefs, studio: true };
}

const DETAIL = {
  schemaVersion: "omega-workspace-deployments/v1", ...VIEW,
  revisions: [
    revision(3, "live", { ZETA: SECRET_VALUE, ALPHA: "another-value-1" }, ["VAULT_B", "VAULT_A"]),
    revision(2, "superseded", { OLD_ONLY: "old-value" }, [])
  ]
};

function client() {
  return new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch: async () => json(DETAIL) });
}

describe("DeploymentClient.envNames: the live revision's setting and secret names, never values", () => {
  it("reads the deployment once and returns sorted names of the live revision only", async () => {
    const { calls, client } = recorder(() => json(DETAIL));
    const names = await client.envNames(ID);
    expect(names).toEqual({ id: ID, name: "sample", liveRevision: 3, env: ["ALPHA", "ZETA"], secretRefs: ["VAULT_A", "VAULT_B"] });
    expect(calls).toHaveLength(1);
    expect([calls[0]!.init.method, calls[0]!.url]).toEqual(["GET", `${COLLECTION}/${ID}`]);
    expect(JSON.stringify(names)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(names)).not.toContain("another-value-1");
  });

  it("answers no names and a null live revision when nothing is live", async () => {
    const names = await recorder(() => json({ ...DETAIL, liveRevision: null })).client.envNames(ID);
    expect(names).toMatchObject({ liveRevision: null, env: [], secretRefs: [] });
  });

  it("refuses an answer whose live revision is not listed, or whose setting names are not names", async () => {
    expect(await failure(recorder(() => json({ ...DETAIL, liveRevision: 9 })).client.envNames(ID))).toMatchObject({ code: "invalid_response" });
    const odd = { ...DETAIL, revisions: [revision(3, "live", { "NOT A NAME": "x" }, [])] };
    const error = await failure(recorder(() => json(odd)).client.envNames(ID));
    expect(error.code).toBe("invalid_response");
    expect(error.message).not.toContain("NOT A NAME");
  });

  it("is a separate read: the revisions listing still leaves settings out", async () => {
    expect((await client().envNames(ID)).env).toEqual(["ALPHA", "ZETA"]);
    const listed = await client().revisions(ID);
    expect(JSON.stringify(listed)).not.toContain("ALPHA");
    expect(JSON.stringify(listed)).not.toContain(SECRET_VALUE);
  });
});

describe("DeploymentClient.changeEnv: one fenced POST against the revision the caller saw live", () => {
  const ACCEPTED = { schemaVersion: "omega-workspace-deployments/v1", ...VIEW, revision: 4, status: "queued", liveRevision: 3, revisionCount: 4 };

  it("POSTs the change body once to /revisions/{revision}/env with expectedRevision and a fresh Idempotency-Key", async () => {
    const { calls, client } = recorder(() => json(ACCEPTED, 202));
    const after = await client.changeEnv(ID, 3, { set: { ALPHA: "v1" }, unset: ["OLD"], secretRefs: { add: ["VAULT_C"], remove: ["VAULT_A"] } }, { expectLive: 3 });
    expect(after).toMatchObject({ id: ID, revision: 4, status: "queued", liveRevision: 3 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["POST", `${COLLECTION}/${ID}/revisions/3/env`]);
    expect(JSON.parse(String(call.init.body))).toEqual({
      expectedRevision: 3, set: { ALPHA: "v1" }, unset: ["OLD"], secretRefs: { add: ["VAULT_C"], remove: ["VAULT_A"] }
    });
    expect(header(call, "content-type")).toBe("application/json");
    expect(header(call, "idempotency-key")).toMatch(/^omega-env-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(call.init.redirect).toBe("error");
  });

  it("sends only the parts given, a new key per call, and the caller's key when one is given", async () => {
    const { calls, client } = recorder(() => json(ACCEPTED, 202));
    await client.changeEnv(ID, 3, { unset: ["OLD"] }, { expectLive: 3 });
    await client.changeEnv(ID, 3, { unset: ["OLD"] }, { expectLive: 3 });
    await client.changeEnv(ID, 3, { set: { A: "1" }, message: "why" }, { expectLive: 3, idempotencyKey: "retry-key-1" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ expectedRevision: 3, unset: ["OLD"] });
    expect(header(calls[0], "idempotency-key")).not.toBe(header(calls[1], "idempotency-key"));
    expect(header(calls[2], "idempotency-key")).toBe("retry-key-1");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ expectedRevision: 3, set: { A: "1" }, message: "why" });
  });

  it("accepts a 200 replay as the same answer", async () => {
    const after = await recorder(() => json(ACCEPTED, 200)).client.changeEnv(ID, 3, { set: { A: "1" } }, { expectLive: 3 });
    expect(after.revision).toBe(4);
  });

  it("validates before any request: whole-number revisions, a non-empty change, names, and the key", async () => {
    const { calls, client } = recorder(() => json(ACCEPTED, 202));
    expect(await failure(client.changeEnv(ID, 0, { set: { A: "1" } }, { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.changeEnv(ID, 3, { set: { A: "1" } }, { expectLive: 1.5 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.changeEnv(ID, 3, {}, { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.changeEnv(ID, 3, { set: {}, unset: [] }, { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.changeEnv(ID, 3, { unset: ["not a name"] }, { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.changeEnv(ID, 3, { secretRefs: { add: ["X"], remove: ["X"] } }, { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.changeEnv(ID, 3, { set: { A: "1" } }, { expectLive: 3, idempotencyKey: " padded " }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.changeEnv("../escape", 3, { set: { A: "1" } }, { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    const valueError = await failure(client.changeEnv(ID, 3, { set: { "BAD NAME": SECRET_VALUE } }, { expectLive: 3 }));
    expect(valueError.code).toBe("invalid_request");
    expect(valueError.message).not.toContain(SECRET_VALUE);
    expect(calls).toHaveLength(0);
  });

  it("refuses an answer for another deployment", async () => {
    const error = await failure(recorder(() => json({ ...ACCEPTED, id: "dep-ffffffffffffffff" }, 202)).client.changeEnv(ID, 3, { set: { A: "1" } }, { expectLive: 3 }));
    expect(error.code).toBe("invalid_response");
  });

  it("reports 409 revision_conflict with the live revision, once, never retrying and never quoting the body", async () => {
    const body = { error: { code: "revision_conflict", message: `live is 5; you sent ${SECRET_VALUE}`, detail: { liveRevision: 5 } } };
    const { calls, client } = recorder(() => json(body, 409));
    const error = await failure(client.changeEnv(ID, 3, { set: { A: SECRET_VALUE } }, { expectLive: 3 }));
    expect(error).toMatchObject({ code: "conflict", status: 409, serverCode: "revision_conflict", liveRevision: 5 });
    expect(error.message).toContain("revision 5 is live now");
    expect(error.message).not.toContain(SECRET_VALUE);
    expect(calls).toHaveLength(1);
  });

  it("reports 400 env_budget_exceeded with the names and byte counts the detail gives, never a value", async () => {
    const body = {
      code: "env_budget_exceeded",
      error: {
        code: "env_budget_exceeded", message: `too big: BIG=${SECRET_VALUE}`,
        detail: { limitBytes: 98304, totalBytes: 120000, largest: [{ name: "BIG", bytes: 70000, value: SECRET_VALUE }, { name: "MEDIUM", bytes: 30000 }] }
      }
    };
    const error = await failure(recorder(() => json(body, 400)).client.changeEnv(ID, 3, { set: { BIG: SECRET_VALUE } }, { expectLive: 3 }));
    expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "env_budget_exceeded" });
    expect(error.envBudget).toEqual({ limitBytes: 98304, totalBytes: 120000, names: [{ name: "BIG", bytes: 70000 }, { name: "MEDIUM", bytes: 30000 }] });
    expect(error.message).toContain("BIG (70000 bytes)");
    expect(error.message).toContain("98304");
    expect(error.message).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(error.envBudget)).not.toContain(SECRET_VALUE);
  });

  it("reads the one long name form of env_budget_exceeded", async () => {
    const body = { error: { code: "env_budget_exceeded", detail: { name: "LONG_ONE", bytes: 140000, limitBytes: 131072 } } };
    const error = await failure(recorder(() => json(body, 400)).client.changeEnv(ID, 3, { set: { LONG_ONE: "x" } }, { expectLive: 3 }));
    expect(error.envBudget).toEqual({ limitBytes: 131072, totalBytes: null, names: [{ name: "LONG_ONE", bytes: 140000 }] });
  });

  it("leaves envBudget null on any other refusal", async () => {
    const error = await failure(recorder(() => json({ error: { code: "deployment_busy" } }, 409)).client.changeEnv(ID, 3, { set: { A: "1" } }, { expectLive: 3 }));
    expect(error.envBudget).toBeNull();
    expect(error.serverCode).toBe("deployment_busy");
  });
});

describe("DeploymentClient.envSettings: the same read as envNames, keeping the plain settings' values", () => {
  it("reads the deployment once and keeps the live revision's plain values and its secret reference names", async () => {
    const { calls, client } = recorder(() => json(DETAIL));
    const settings = await client.envSettings(ID);
    expect(calls).toHaveLength(1);
    expect([calls[0]!.init.method, calls[0]!.url]).toEqual(["GET", `${COLLECTION}/${ID}`]);
    expect({ ...settings, env: { ...settings.env } }).toEqual({
      id: ID, name: "sample", liveRevision: 3, env: { ALPHA: "another-value-1", ZETA: SECRET_VALUE }, secretRefs: ["VAULT_A", "VAULT_B"]
    });
    expect(JSON.stringify(settings)).not.toContain("old-value");
  });

  it("treats a name listed in secretRefs as a secret: its env value is never kept, and the name is listed once", async () => {
    const vaultValue = "vault-value-the-client-never-keeps";
    const overlap = { ...DETAIL, revisions: [revision(3, "live", { ALPHA: "another-value-1", VAULT_A: vaultValue }, ["VAULT_A", "VAULT_A"])] };
    const settings = await recorder(() => json(overlap)).client.envSettings(ID);
    expect(Object.keys(settings.env)).toEqual(["ALPHA"]);
    expect(Object.hasOwn(settings.env, "VAULT_A")).toBe(false);
    expect(settings.secretRefs).toEqual(["VAULT_A"]);
    expect(JSON.stringify(settings)).not.toContain(vaultValue);
  });

  it("answers no settings and a null live revision when nothing is live", async () => {
    const settings = await recorder(() => json({ ...DETAIL, liveRevision: null })).client.envSettings(ID);
    expect({ ...settings, env: { ...settings.env } }).toEqual({ id: ID, name: "sample", liveRevision: null, env: {}, secretRefs: [] });
  });

  it("refuses a setting whose value is not text, without quoting the answer", async () => {
    const odd = { ...DETAIL, revisions: [revision(3, "live", { ALPHA: 42 as unknown as string, ZETA: SECRET_VALUE }, [])] };
    const error = await failure(recorder(() => json(odd)).client.envSettings(ID));
    expect(error.code).toBe("invalid_response");
    expect(error.message).not.toContain(SECRET_VALUE);
    expect(error.message).not.toContain("42");
  });

  it("refuses an answer for another deployment", async () => {
    const error = await failure(recorder(() => json({ ...DETAIL, id: "dep-fedcba9876543210" })).client.envSettings(ID));
    expect(error.code).toBe("invalid_response");
  });
});
