import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// Deterministic fixtures only: a fake fetch answering the customer contract's rotateWorkspaceDeploymentGithubSecret
// (POST /workspace/deployments/{id}/source/github/webhook-secret; request RotateWorkspaceDeploymentGithubSecretRequest,
// an empty closed object; 200 RotateWorkspaceDeploymentGithubSecretResponse { url, secret?, request_id?, receipt? },
// closed; Idempotency-Key required; a replay of a key omits `secret`). No network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const ROUTE = `${BASE}/workspace/deployments/${ID}/source/github/webhook-secret`;
const SECRET = "fixture-rotated-webhook-value-shown-once";
const HOOK = "https://cp.example/omega/hooks/github/dep-0123456789abcdef";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Call { readonly url: string; readonly init: RequestInit }
interface Rotation {
  readonly url: string; readonly secret?: string; readonly request_id?: string; readonly receipt?: Record<string, unknown>;
  readonly created: boolean; readonly replayed: boolean; readonly idempotencyKey: string;
}
// Typed by hand so this file compiles before the method exists (the red commit).
type SecretClient = DeploymentClient & { rotateGithubSecret(id: string, options?: { idempotencyKey?: string }): Promise<Rotation> };

function recorder(answer: (url: string, init: RequestInit) => Response) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) as SecretClient };
}
function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}
function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}
async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}
const refusal = (status: number, code: string, headers: Record<string, string> = {}) =>
  json({ code, message: `refused: ${code}`, error: { code, message: `refused: ${code}` } }, status, headers);

describe("DeploymentClient.rotateGithubSecret", () => {
  it("sends ONE POST with an empty JSON body, the bearer and a fresh UUID Idempotency-Key; an answer with the secret is created", async () => {
    const { calls, client } = recorder(() => json({ url: HOOK, secret: SECRET, request_id: "req-1", receipt: { rotated: 1 } }));
    expect(typeof client.rotateGithubSecret).toBe("function");
    const rotation = await client.rotateGithubSecret(ID);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ROUTE);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({});
    expect(header(calls[0], "content-type")).toBe("application/json");
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    const key = header(calls[0], "idempotency-key");
    expect(key).toMatch(UUID);
    expect(rotation).toEqual({ url: HOOK, secret: SECRET, request_id: "req-1", receipt: { rotated: 1 }, created: true, replayed: false, idempotencyKey: key });
  });

  it("sends the caller's key as given; an answer without the secret is a replay of that key (replayOmits: secret)", async () => {
    const { calls, client } = recorder(() => json({ url: HOOK }));
    const rotation = await client.rotateGithubSecret(ID, { idempotencyKey: "--rotate-7" });
    expect(calls).toHaveLength(1);
    expect(header(calls[0], "idempotency-key")).toBe("--rotate-7");
    expect(rotation).toEqual({ url: HOOK, created: false, replayed: true, idempotencyKey: "--rotate-7" });
    expect(Object.hasOwn(rotation, "secret")).toBe(false);
  });

  // Once an answer carries a secret the rotation has happened (the old secret is dead and a replay omits the new one),
  // so the secret is kept whatever else the answer holds; only the rest is dropped when malformed.
  it.each([
    ["no url", { secret: SECRET }, ""],
    ["a url that is not a string", { url: 7, secret: SECRET }, ""],
    ["a url over 512 characters", { url: `https://cp.example/${"a".repeat(512)}`, secret: SECRET }, ""],
    ["a secret holding a control character", { url: HOOK, secret: "fixture\u001b[31m" }, HOOK],
    ["a request_id over 64 characters", { url: HOOK, secret: SECRET, request_id: "r".repeat(65) }, HOOK],
    ["a receipt that is an array", { url: HOOK, secret: SECRET, receipt: [] }, HOOK],
    ["a field the contract does not name", { url: HOOK, secret: SECRET, schemaVersion: "omega-workspace-deployments/v1" }, HOOK]
  ])("keeps the rotated secret from an answer with %s", async (_label, body, url) => {
    const { calls, client } = recorder(() => json(body));
    const rotation = await client.rotateGithubSecret(ID);
    expect(rotation.created).toBe(true);
    expect(rotation.secret).toBe((body as { secret: string }).secret);
    expect(rotation.url).toBe(url);
    expect(rotation).not.toHaveProperty("schemaVersion");
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["no url and no secret", {}],
    ["a url that is not a string and no secret", { url: 7 }],
    ["a url over 512 characters and no secret", { url: `https://cp.example/${"a".repeat(512)}` }],
    ["an empty secret", { url: HOOK, secret: "" }],
    ["a secret that is not a string", { url: HOOK, secret: 42 }],
    ["an array", [{ url: HOOK }]],
    ["null", null]
  ])("refuses an answer with %s as invalid_response", async (_label, body) => {
    const { calls, client } = recorder(() => json(body));
    expect((await failure(client.rotateGithubSecret(ID))).code).toBe("invalid_response");
    expect(calls).toHaveLength(1);
  });

  it("refuses a malformed key or deployment id before any request", async () => {
    const { calls, client } = recorder(() => { throw new Error("no request expected"); });
    for (const key of ["", " lead", "trail ", "k".repeat(257), "line\nbreak", "tab\tkey", "café"]) {
      expect((await failure(client.rotateGithubSecret(ID, { idempotencyKey: key }))).code, JSON.stringify(key)).toBe("invalid_request");
    }
    expect((await failure(client.rotateGithubSecret("../escape"))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it.each([
    [400, "idempotency_key_required", "bad_request"],
    [403, "role_forbidden", "forbidden"],
    [403, "workspace_scope_denied", "forbidden"],
    [404, "not_found", "not_found"],
    [409, "deployment_busy", "conflict"],
    [409, "limit_reached", "conflict"],
    [413, "bundle_too_large", "refused"],
    [429, "rate_limited", "rate_limited"],
    [503, "github_rate_limited", "unavailable"],
    [503, "egress_refused", "unavailable"]
  ])("a %i %s refusal is one request, typed with its status and code, never retried", async (status, code, kind) => {
    const { calls, client } = recorder(() => refusal(status, code, status === 429 || status === 503 ? { "retry-after": "30" } : {}));
    const error = await failure(client.rotateGithubSecret(ID));
    expect(calls).toHaveLength(1);
    expect(error.code).toBe(kind);
    expect(error.serverCode).toBe(code);
    expect(Object.hasOwn(error, "status") ? (error as unknown as { status: unknown }).status : undefined).toBe(status);
    if (status === 429 || status === 503) expect(error.retryAfterSeconds).toBe(30);
    expect(error.message).not.toContain(TOKEN);
  });

  it("a transport failure is one request, reported as network without the request's headers", async () => {
    const calls: Call[] = [];
    const client = new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init }); throw new TypeError(`socket hang up Bearer ${TOKEN}`);
    } }) as SecretClient;
    const error = await failure(client.rotateGithubSecret(ID, { idempotencyKey: "retry-1" }));
    expect(calls).toHaveLength(1);
    expect(error.code).toBe("network");
    expect(error.message).not.toContain(TOKEN);
  });
});
