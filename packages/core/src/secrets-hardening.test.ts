import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  createCallbackOmegaSecretProvider, createEnvironmentOmegaSecretProvider, createHttpOmegaSecretProvider, createStaticOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy, resolveOmegaSecretReference, type OmegaSecretResolutionEvidence
} from "./secrets.js";

/** Secret providers and lease policy: misses are misses, errors never echo a secret, the policy fails closed. */
const KEY = "sk-" + "live-" + "abcdefghijklmnopqrstuvwx";
const NOW = "2026-10-08T12:00:00.000Z";
let servers: Server[] = [];
afterEach(() => { for (const s of servers) s.close(); servers = []; });

async function httpProvider(handler: (req: IncomingMessage, body: string) => { status: number; body?: string }, headers?: Record<string, string>) {
  const seen: Array<{ headers: IncomingMessage["headers"]; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += String(c); });
    req.on("end", () => { seen.push({ headers: req.headers, body }); const r = handler(req, body); res.writeHead(r.status, { "content-type": "application/json" }).end(r.body ?? ""); });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { seen, provider: createHttpOmegaSecretProvider({ id: "vault", endpoint: `http://127.0.0.1:${port}/resolve`, ...(headers ? { headers } : {}) }) };
}

describe("providers: a miss is a miss", () => {
  it("environment: unset, empty, and inherited names are missing and carry no value", async () => {
    const p = createEnvironmentOmegaSecretProvider({ env: { SET: "v", EMPTY: "" } });
    expect(await resolveOmegaSecretReference(p, { name: "SET" })).toMatchObject({ value: "v", evidence: { status: "resolved" } });
    for (const name of ["EMPTY", "NOPE", "toString", "constructor", "__proto__"]) {
      const r = await resolveOmegaSecretReference(p, { name });
      expect(r.value, name).toBeUndefined();
      expect(r.evidence.status, name).toBe("missing");
      expect(r.evidence.resolvedAt, name).toBeUndefined();
    }
  });

  it("environment prefix applies, and the real process.env is used by default", async () => {
    process.env["OMEGA_R2_SECRET_PROBE"] = "from-env";
    try {
      expect((await resolveOmegaSecretReference(createEnvironmentOmegaSecretProvider({ prefix: "OMEGA_R2_" }), { name: "SECRET_PROBE" })).value).toBe("from-env");
      expect((await resolveOmegaSecretReference(createEnvironmentOmegaSecretProvider(), { name: "OMEGA_R2_SECRET_PROBE" })).value).toBe("from-env");
    } finally { delete process.env["OMEGA_R2_SECRET_PROBE"]; }
  });

  it("static: prototype names do not resolve to functions", async () => {
    const p = createStaticOmegaSecretProvider({ values: { a: "1" } });
    for (const name of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      const r = await resolveOmegaSecretReference(p, { name });
      expect(r.value, name).toBeUndefined();
      expect(r.evidence.status, name).toBe("missing");
    }
  });

  it("a callback provider returning an empty value, a non-string value, or nothing is a miss, not a resolved secret", async () => {
    for (const result of ["", { value: "" }, { value: "", status: "resolved" }, { value: 42 }, { value: { a: 1 } }, undefined, {}, { status: "resolved" }] as never[]) {
      const r = await resolveOmegaSecretReference(createCallbackOmegaSecretProvider({ id: "c", resolve: () => result }), { name: "K" });
      expect(r.value, JSON.stringify(result)).toBeUndefined();
      expect(r.evidence.status, JSON.stringify(result)).toBe("missing");
    }
    const denied = await resolveOmegaSecretReference(createCallbackOmegaSecretProvider({ id: "c", resolve: () => ({ status: "denied", summary: "no" }) }), { name: "K" });
    expect(denied.evidence).toMatchObject({ status: "denied", summary: "no" });
  });

  it("a reference naming another provider is invalid and the provider is never asked", async () => {
    let asked = 0;
    const p = createCallbackOmegaSecretProvider({ id: "a", resolve: () => { asked += 1; return "v"; } });
    expect((await resolveOmegaSecretReference(p, { name: "K", providerId: "b" })).evidence.status).toBe("invalid");
    expect(asked).toBe(0);
  });

  it("a provider that throws (sync or async) is failed, and a key inside the error never reaches the evidence", async () => {
    for (const resolve of [() => { throw new Error(`vault rejected token ${KEY}`); }, async () => { throw new Error(`vault rejected token ${KEY}`); }]) {
      const r = await resolveOmegaSecretReference(createCallbackOmegaSecretProvider({ id: "c", resolve }), { name: "K" });
      expect(r.evidence.status).toBe("failed");
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(r.value).toBeUndefined();
    }
  });

  it("a resolved secret's value is only in `value`, never in the evidence", async () => {
    const r = await resolveOmegaSecretReference(createStaticOmegaSecretProvider({ values: { K: KEY } }), { name: "K" });
    expect(r.value).toBe(KEY);
    expect(JSON.stringify(r.evidence)).not.toContain(KEY);
  });

  it("20 concurrent resolutions each get their own value", async () => {
    const p = createCallbackOmegaSecretProvider({ id: "c", resolve: async (ref) => { await new Promise((r) => setTimeout(r, Math.random() * 10)); return `v-${ref.name}`; } });
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => resolveOmegaSecretReference(p, { name: `n${i}` })));
    out.forEach((r, i) => expect(r.value).toBe(`v-n${i}`));
  });
});

describe("HTTP provider against a real local server", () => {
  it("posts the reference with the caller's headers and reads value, version and expiry", async () => {
    const { provider, seen } = await httpProvider(() => ({ status: 200, body: JSON.stringify({ value: KEY, version: "v7", expiresAt: "2026-10-09T00:00:00Z", summary: "ok" }) }), { authorization: "Bearer svc-token" });
    const r = await resolveOmegaSecretReference(provider, { name: "db", namespace: "prod", version: "7", path: "a/b" });
    expect(r.value).toBe(KEY);
    expect(r.evidence).toMatchObject({ status: "resolved", version: "v7", expiresAt: "2026-10-09T00:00:00Z" });
    expect(seen[0]!.headers["authorization"]).toBe("Bearer svc-token");
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(seen[0]!.body)).toEqual({ name: "db", namespace: "prod", version: "7", path: "a/b" });
    expect(JSON.stringify(r.evidence)).not.toContain("svc-token");
  });

  it.each([[401, "denied"], [403, "denied"], [404, "missing"], [500, "failed"], [503, "failed"], [429, "failed"]])("HTTP %i is %s with no value", async (status, expected) => {
    const { provider } = await httpProvider(() => ({ status, body: JSON.stringify({ value: KEY }) }));
    const r = await resolveOmegaSecretReference(provider, { name: "x" });
    expect(r.evidence.status).toBe(expected);
    expect(r.value).toBeUndefined();
  });

  it("an empty body, a non-object body, malformed JSON and a non-string value are not resolved secrets", async () => {
    for (const body of ["", "[]", "\"just a string\"", "{not json", JSON.stringify({ value: 12345 }), JSON.stringify({ value: "" })]) {
      const { provider } = await httpProvider(() => ({ status: 200, body }));
      const r = await resolveOmegaSecretReference(provider, { name: "x" });
      expect(r.value, body).toBeUndefined();
      expect(r.evidence.status, body).not.toBe("resolved");
    }
  });

  it("a vault that never answers is cut at timeoutMs (default 10 s) and reported failed, not waited on forever", async () => {
    const server = createServer(() => { /* never responds */ });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const t0 = Date.now();
    const r = await resolveOmegaSecretReference(createHttpOmegaSecretProvider({ id: "slow", endpoint: `http://127.0.0.1:${port}/`, timeoutMs: 250 }), { name: "x" });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.evidence.status).toBe("failed");
    expect(r.evidence.summary).toMatch(/slow/);
    server.closeAllConnections();
  });

  it("a connection error is failed (the endpoint is closed), and a body status of denied is honoured", async () => {
    const dead = createHttpOmegaSecretProvider({ id: "dead", endpoint: "http://127.0.0.1:1/resolve" });
    expect((await resolveOmegaSecretReference(dead, { name: "x" })).evidence.status).toBe("failed");
    const { provider } = await httpProvider(() => ({ status: 200, body: JSON.stringify({ status: "denied" }) }));
    expect((await resolveOmegaSecretReference(provider, { name: "x" })).evidence.status).toBe("denied");
  });
});

describe("lease policy fails closed", () => {
  const ev = (over: Partial<OmegaSecretResolutionEvidence> = {}): OmegaSecretResolutionEvidence => ({
    providerId: "p", providerKind: "http", name: "K", status: "resolved", resolvedAt: "2026-10-08T11:59:00.000Z", latencyMs: 1, summary: "s", ...over
  });
  const kinds = (e: ReturnType<typeof evaluateOmegaSecretLeasePolicy>) => Object.fromEntries(e.findings.map((f) => [f.kind, f.status]));

  it("any non-resolved status blocks", () => {
    for (const status of ["missing", "denied", "invalid", "failed"] as const) {
      const e = evaluateOmegaSecretLeasePolicy([ev({ status })], {}, { evaluatedAt: NOW });
      expect(e).toMatchObject({ status: "blocked", failed: 1 });
    }
  });

  it("max age: exactly at the limit passes, one ms over fails, a missing or invalid resolvedAt fails, and a nonsense limit never passes silently", () => {
    const at = (resolvedAt: string | undefined, maxAgeMs: number) => kinds(evaluateOmegaSecretLeasePolicy([ev({ resolvedAt })], { maxAgeMs }, { evaluatedAt: NOW }))["resolved_age"];
    expect(at("2026-10-08T11:59:00.000Z", 60_000)).toBe("passed");
    expect(at("2026-10-08T11:58:59.999Z", 60_000)).toBe("failed");
    expect(at(undefined, 60_000)).toBe("failed");
    expect(at("garbage", 60_000)).toBe("failed");
    expect(at("2026-10-08T11:59:00.000Z", Number.NaN)).toBe("failed");
    expect(at("2026-10-08T13:00:00.000Z", 1)).toBe("passed"); // a clock-skewed future resolvedAt is age 0, not negative
  });

  it("expiry: a lease expiring exactly now is expired, a bad timestamp fails, a missing one fails only when required, and the renewal window warns", () => {
    const run = (expiresAt: string | undefined, policy: object) => evaluateOmegaSecretLeasePolicy([ev({ expiresAt })], policy, { evaluatedAt: NOW });
    expect(kinds(run(NOW, { requireExpiresAt: true }))["expires_at"]).toBe("failed");
    expect(kinds(run("2026-10-08T12:00:00.001Z", { requireExpiresAt: true }))["expires_at"]).toBe("passed");
    expect(kinds(run("not a date", { requireExpiresAt: true }))["expires_at"]).toBe("failed");
    expect(kinds(run(undefined, { requireExpiresAt: true }))["expires_at"]).toBe("failed");
    expect(kinds(run(undefined, { renewWithinMs: 1000 }))["expires_at"]).toBe("not_applicable");
    const soon = run("2026-10-08T12:00:30.000Z", { renewWithinMs: 60_000 });
    expect(kinds(soon)["renewal_window"]).toBe("warning");
    expect(soon.status).toBe("review_required");
    expect(kinds(run("2026-10-08T14:00:00.000Z", { renewWithinMs: 60_000 }))["renewal_window"]).toBe("passed");
  });

  it("provider allow-lists, version requirement, and the status ladder (blocked > review_required > ready)", () => {
    expect(kinds(evaluateOmegaSecretLeasePolicy([ev()], { providerIds: ["other"] }, { evaluatedAt: NOW }))["provider_id"]).toBe("failed");
    expect(kinds(evaluateOmegaSecretLeasePolicy([ev()], { providerKinds: ["environment"] }, { evaluatedAt: NOW }))["provider_kind"]).toBe("failed");
    expect(kinds(evaluateOmegaSecretLeasePolicy([ev()], { providerIds: [], providerKinds: [] }, { evaluatedAt: NOW }))).toEqual({ resolution_status: "passed" });
    for (const version of [undefined, "", "   "]) expect(kinds(evaluateOmegaSecretLeasePolicy([ev({ version })], { requireVersion: true }, { evaluatedAt: NOW }))["version"]).toBe("failed");
    expect(kinds(evaluateOmegaSecretLeasePolicy([ev({ version: "3" })], { requireVersion: true }, { evaluatedAt: NOW }))["version"]).toBe("passed");
    const mixed = evaluateOmegaSecretLeasePolicy([ev({ expiresAt: "2026-10-08T12:00:30.000Z" }), ev({ status: "missing" })], { renewWithinMs: 60_000 }, { evaluatedAt: NOW });
    expect(mixed.status).toBe("blocked");
    expect(mixed).toMatchObject({ checkedSecrets: 2 });
    expect(mixed.passed + mixed.warnings + mixed.failed).toBeLessThanOrEqual(mixed.findings.length);
  });

  it("every secret is judged on its own: one failing secret does not hide behind a passing one, and counts add up", () => {
    const e = evaluateOmegaSecretLeasePolicy([ev(), ev({ name: "B", resolvedAt: "2020-01-01T00:00:00Z" }), ev({ name: "C" })], { maxAgeMs: 120_000 }, { evaluatedAt: NOW });
    expect(e.findings.filter((f) => f.status === "failed").map((f) => f.name)).toEqual(["B"]);
    expect(e.passed + e.warnings + e.failed).toBe(e.findings.length - e.findings.filter((f) => f.status === "not_applicable").length);
    expect(e.status).toBe("blocked");
  });
});
