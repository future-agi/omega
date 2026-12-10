import { describe, expect, it } from "vitest";
import * as clientModule from "./client.js";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// Deterministic fixtures only: a fake fetch answering the customer contract's four domain routes
// (listWorkspaceDeploymentDomains, addWorkspaceDeploymentDomain, verifyWorkspaceDeploymentDomain,
// removeWorkspaceDeploymentDomain). No network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const DOMAINS = `${BASE}/workspace/deployments/${ID}/domains`;
const SCHEMA = "omega-workspace-deployments/v1";

const PENDING = {
  hostname: "app.example.com", deploymentId: ID, certificate: "none", certificateExpiresAt: null, certificateCheckedAt: null, state: "pending",
  verification: { type: "TXT", name: "_omega-challenge.app.example.com", value: "omega-verify=4f1c2b" }
};
const ATTACHED = {
  hostname: "www.example.com", deploymentId: ID, certificate: "pending", certificateExpiresAt: null, certificateCheckedAt: "2026-11-18T10:00:00.000Z", state: "attached"
};

interface Call { readonly url: string; readonly init: RequestInit }

type DomainClient = DeploymentClient & {
  domains(id: string): Promise<readonly Record<string, unknown>[]>;
  addDomain(id: string, hostname: string, options?: { idempotencyKey?: string }): Promise<{ domain: Record<string, unknown>; created: boolean; idempotencyKey: string }>;
  verifyDomain(id: string, hostname: string): Promise<Record<string, unknown>>;
  removeDomain(id: string, hostname: string): Promise<{ hostname: string; deploymentId: string; removed: true }>;
};

function recorder(answer: (url: string, init: RequestInit) => Response) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) as DomainClient };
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

const refusal = (status: number, code: string) => json({ code, message: `refused: ${code}`, error: { code, message: `refused: ${code}` } }, status);

describe("DeploymentClient custom domains", () => {
  it("domains: one GET of the deployment's single page, typed pending and attached claims", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: SCHEMA, domains: [PENDING, ATTACHED] }));
    const domains = await client.domains(ID);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(DOMAINS);
    expect(calls[0]!.init.method).toBe("GET");
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(calls[0], "idempotency-key")).toBeNull();
    expect(domains).toEqual([
      { ...PENDING },
      { ...ATTACHED, verification: null }
    ]);
  });

  it("domains: a pending claim without its TXT record, or another deployment's claim, is an invalid answer", async () => {
    const { verification: _verification, ...withoutRecord } = PENDING;
    for (const domains of [[withoutRecord], [{ ...ATTACHED, deploymentId: "dep-ffffffffffffffff" }], "nope"]) {
      const { client } = recorder(() => json({ schemaVersion: SCHEMA, domains }));
      expect((await failure(client.domains(ID))).code).toBe("invalid_response");
    }
  });

  it("addDomain: one POST with the normalized hostname and a fresh UUID Idempotency-Key; 201 is a new claim", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: SCHEMA, ...PENDING }, 201));
    const added = await client.addDomain(ID, "  App.Example.COM.  ");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(DOMAINS);
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ hostname: "app.example.com" });
    const key = header(calls[0], "idempotency-key");
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(added).toEqual({ domain: { ...PENDING }, created: true, idempotencyKey: key });
  });

  it("addDomain: the caller's key is sent as given; a 200 is an existing claim, not a new one", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: SCHEMA, ...ATTACHED }));
    const added = await client.addDomain(ID, "www.example.com", { idempotencyKey: "retry-key-1" });
    expect(header(calls[0], "idempotency-key")).toBe("retry-key-1");
    expect(added).toMatchObject({ created: false, idempotencyKey: "retry-key-1", domain: { state: "attached", hostname: "www.example.com" } });
  });

  it("addDomain: an answer for another hostname is an invalid answer", async () => {
    const { client } = recorder(() => json({ schemaVersion: SCHEMA, ...PENDING, hostname: "other.example.com" }, 201));
    expect((await failure(client.addDomain(ID, "app.example.com"))).code).toBe("invalid_response");
  });

  it("verifyDomain: one POST to the path-encoded hostname, without an Idempotency-Key", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: SCHEMA, ...ATTACHED }));
    const domain = await client.verifyDomain(ID, "WWW.example.com");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${DOMAINS}/${encodeURIComponent("www.example.com")}/verify`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
    expect(header(calls[0], "idempotency-key")).toBeNull();
    expect(domain).toMatchObject({ hostname: "www.example.com", state: "attached", certificate: "pending" });
  });

  it("verifyDomain: an internationalized name is sent in its ASCII (punycode) form", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: SCHEMA, ...ATTACHED, hostname: "xn--bcher-kva.example" }));
    await client.verifyDomain(ID, "Bücher.example");
    expect(calls[0]!.url).toBe(`${DOMAINS}/xn--bcher-kva.example/verify`);
  });

  it("removeDomain: one DELETE without an Idempotency-Key; the receipt says removed", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: SCHEMA, hostname: "app.example.com", deploymentId: ID, removed: true }));
    const receipt = await client.removeDomain(ID, "app.example.com");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${DOMAINS}/app.example.com`);
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(header(calls[0], "idempotency-key")).toBeNull();
    expect(receipt).toEqual({ hostname: "app.example.com", deploymentId: ID, removed: true });
  });

  it("refuses a hostname the contract does not take before any request", async () => {
    const { calls, client } = recorder(() => { throw new Error("no request expected"); });
    for (const bad of ["https://app.example.com", "app.example.com/path", "app.example.com:8443", "*.example.com", "192.0.2.10", "[2001:db8::1]",
      "localhost", "", "   ", "bad_label.example.com", "-lead.example.com", "trail-.example.com", `${"a".repeat(64)}.example.com`,
      `${"abcdefghi.".repeat(26)}com`, "user@app.example.com", "app..example.com", "app.example.com?x=1"]) {
      const error = await failure(client.verifyDomain(ID, bad));
      expect(error.code, bad).toBe("invalid_request");
      expect((await failure(client.addDomain(ID, bad))).code, bad).toBe("invalid_request");
      expect((await failure(client.removeDomain(ID, bad))).code, bad).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
  });

  it("exports the hostname normalizer the CLI checks with before any request", () => {
    const normalize = (clientModule as Record<string, unknown>).normalizeDeploymentHostname as ((value: string) => string) | undefined;
    expect(typeof normalize).toBe("function");
    expect(normalize!(" Shop.Example.org. ")).toBe("shop.example.org");
    expect(() => normalize!("*.example.org")).toThrow(DeploymentClientError);
  });

  it("refuses an Idempotency-Key the contract does not take before any request", async () => {
    const { calls, client } = recorder(() => { throw new Error("no request expected"); });
    for (const key of ["", " padded ", "x".repeat(257), "tab\tkey"]) {
      expect((await failure(client.addDomain(ID, "app.example.com", { idempotencyKey: key }))).code).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
  });

  it("typed refusals: the contract's codes reach serverCode with the HTTP status, and no call is retried", async () => {
    const cases: Array<[string, (client: DomainClient) => Promise<unknown>, number, string, string]> = [
      ["add", (client) => client.addDomain(ID, "app.example.com"), 409, "domain_taken", "conflict"],
      ["add", (client) => client.addDomain(ID, "app.example.com"), 409, "idempotency_conflict", "conflict"],
      ["add", (client) => client.addDomain(ID, "app.example.com"), 409, "limit_reached", "conflict"],
      ["add", (client) => client.addDomain(ID, "app.example.com"), 403, "role_forbidden", "forbidden"],
      ["verify", (client) => client.verifyDomain(ID, "app.example.com"), 409, "domain_unverified", "conflict"],
      ["verify", (client) => client.verifyDomain(ID, "app.example.com"), 502, "domain_attach_failed", "server_error"],
      ["verify", (client) => client.verifyDomain(ID, "app.example.com"), 503, "dns_unavailable", "unavailable"],
      ["remove", (client) => client.removeDomain(ID, "app.example.com"), 404, "not_found", "not_found"],
      ["list", (client) => client.domains(ID), 503, "deployments_unavailable", "unavailable"]
    ];
    for (const [label, call, status, serverCode, code] of cases) {
      const { calls, client } = recorder(() => refusal(status, serverCode));
      const error = await failure(call(client));
      expect({ label, code: error.code, status: error.status, serverCode: error.serverCode }).toEqual({ label, code, status, serverCode });
      expect(error.message).not.toContain(TOKEN);
      expect(calls).toHaveLength(1);
    }
  });

  it("a conflict's message names the domain refusal, not a deployment change", async () => {
    const { client } = recorder(() => refusal(409, "domain_taken"));
    const error = await failure(client.addDomain(ID, "app.example.com"));
    expect(error.message).toMatch(/another deployment/i);
    expect(error.message).not.toMatch(/deployment changed or is busy/);
  });
});
