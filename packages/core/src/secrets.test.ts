import { describe, expect, it, vi } from "vitest";
import {
  createCallbackOmegaSecretProvider,
  createEnvironmentOmegaSecretProvider,
  createHttpOmegaSecretProvider,
  createStaticOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  formatOmegaSecretLeasePolicyEvaluation,
  resolveOmegaSecretReference,
  summarizeOmegaSecretLeasePolicyEvaluation
} from "./index.js";

// ---------------------------------------------------------------------------
// createEnvironmentOmegaSecretProvider
// ---------------------------------------------------------------------------
describe("createEnvironmentOmegaSecretProvider", () => {
  it("resolves a secret present in the provided env map", async () => {
    const provider = createEnvironmentOmegaSecretProvider({ env: { MY_KEY: "my-value" } });
    const resolution = await resolveOmegaSecretReference(provider, { name: "MY_KEY" });
    expect(resolution.value).toBe("my-value");
    expect(resolution.evidence.status).toBe("resolved");
    expect(resolution.evidence.providerKind).toBe("environment");
  });

  it("returns missing status when the env key is absent", async () => {
    const provider = createEnvironmentOmegaSecretProvider({ env: {} });
    const resolution = await resolveOmegaSecretReference(provider, { name: "MISSING_KEY" });
    expect(resolution.value).toBeUndefined();
    expect(resolution.evidence.status).toBe("missing");
  });

  it("applies a prefix to the env lookup key", async () => {
    const provider = createEnvironmentOmegaSecretProvider({
      env: { OMEGA_MY_KEY: "prefixed-value" },
      prefix: "OMEGA_"
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "MY_KEY" });
    expect(resolution.value).toBe("prefixed-value");
    expect(resolution.evidence.status).toBe("resolved");
  });

  it("uses a custom provider id when supplied", () => {
    const provider = createEnvironmentOmegaSecretProvider({ id: "my-env", env: {} });
    expect(provider.id).toBe("my-env");
  });

  it("defaults to provider id 'environment' when none supplied", () => {
    const provider = createEnvironmentOmegaSecretProvider({ env: {} });
    expect(provider.id).toBe("environment");
  });
});

// ---------------------------------------------------------------------------
// createStaticOmegaSecretProvider
// ---------------------------------------------------------------------------
describe("createStaticOmegaSecretProvider", () => {
  it("resolves a secret from the static values map", async () => {
    const provider = createStaticOmegaSecretProvider({ values: { DB_PASS: "s3cr3t" } });
    const resolution = await resolveOmegaSecretReference(provider, { name: "DB_PASS" });
    expect(resolution.value).toBe("s3cr3t");
    expect(resolution.evidence.status).toBe("resolved");
    expect(resolution.evidence.providerKind).toBe("static");
  });

  it("returns missing when the key is absent from the static map", async () => {
    const provider = createStaticOmegaSecretProvider({ values: {} });
    const resolution = await resolveOmegaSecretReference(provider, { name: "ABSENT" });
    expect(resolution.value).toBeUndefined();
    expect(resolution.evidence.status).toBe("missing");
  });

  it("uses a custom provider id", () => {
    const provider = createStaticOmegaSecretProvider({ id: "my-static", values: {} });
    expect(provider.id).toBe("my-static");
    expect(provider.kind).toBe("static");
  });
});

// ---------------------------------------------------------------------------
// createCallbackOmegaSecretProvider
// ---------------------------------------------------------------------------
describe("createCallbackOmegaSecretProvider", () => {
  it("delegates resolution to the provided callback", async () => {
    const provider = createCallbackOmegaSecretProvider({
      id: "custom-cb",
      resolve: (ref) => ({ value: `resolved-${ref.name}`, status: "resolved" as const })
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "API_KEY" });
    expect(resolution.value).toBe("resolved-API_KEY");
    expect(resolution.evidence.status).toBe("resolved");
    expect(resolution.evidence.providerId).toBe("custom-cb");
  });

  it("defaults provider kind to 'custom' when kind is omitted", () => {
    const provider = createCallbackOmegaSecretProvider({ id: "cb", resolve: () => undefined });
    expect(provider.kind).toBe("custom");
  });

  it("uses the specified kind when supplied", () => {
    const provider = createCallbackOmegaSecretProvider({ id: "cb", kind: "http", resolve: () => undefined });
    expect(provider.kind).toBe("http");
  });

  it("wraps a thrown error from the callback as a failed resolution", async () => {
    const provider = createCallbackOmegaSecretProvider({
      id: "cb-throws",
      resolve: () => {
        throw new Error("backend unavailable");
      }
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "TOKEN" });
    expect(resolution.value).toBeUndefined();
    expect(resolution.evidence.status).toBe("failed");
    expect(resolution.evidence.summary).toContain("backend unavailable");
  });

  it("returns undefined/missing when callback returns undefined", async () => {
    const provider = createCallbackOmegaSecretProvider({ id: "cb-missing", resolve: () => undefined });
    const resolution = await resolveOmegaSecretReference(provider, { name: "NOTHING" });
    expect(resolution.value).toBeUndefined();
    expect(resolution.evidence.status).toBe("missing");
  });

  it("returns missing when callback returns an empty string", async () => {
    const provider = createCallbackOmegaSecretProvider({ id: "cb-empty", resolve: () => "" });
    const resolution = await resolveOmegaSecretReference(provider, { name: "EMPTY" });
    expect(resolution.value).toBeUndefined();
    expect(resolution.evidence.status).toBe("missing");
  });
});

// ---------------------------------------------------------------------------
// createHttpOmegaSecretProvider
// ---------------------------------------------------------------------------
describe("createHttpOmegaSecretProvider", () => {
  it("resolves a secret from a successful HTTP response", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ value: "http-secret", status: "resolved" }))
    } as Response);

    const provider = createHttpOmegaSecretProvider({
      id: "http-provider",
      endpoint: "https://vault.example.com/secrets",
      fetch: mockFetch
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "TOKEN" });
    expect(resolution.value).toBe("http-secret");
    expect(resolution.evidence.status).toBe("resolved");
    expect(resolution.evidence.providerKind).toBe("http");
  });

  it("returns missing on HTTP 404", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: () => Promise.resolve("")
    } as Response);

    const provider = createHttpOmegaSecretProvider({
      id: "http-provider",
      endpoint: "https://vault.example.com/secrets",
      fetch: mockFetch
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "ABSENT" });
    expect(resolution.evidence.status).toBe("missing");
    expect(resolution.value).toBeUndefined();
  });

  it("returns denied on HTTP 403", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: () => Promise.resolve("")
    } as Response);

    const provider = createHttpOmegaSecretProvider({
      id: "http-provider",
      endpoint: "https://vault.example.com/secrets",
      fetch: mockFetch
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "FORBIDDEN" });
    expect(resolution.evidence.status).toBe("denied");
  });

  it("returns failed on HTTP 500", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: () => Promise.resolve("")
    } as Response);

    const provider = createHttpOmegaSecretProvider({
      id: "http-provider",
      endpoint: "https://vault.example.com/secrets",
      fetch: mockFetch
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "ERR" });
    expect(resolution.evidence.status).toBe("failed");
  });

  it("returns failed when fetch is not available (non-function passed explicitly)", async () => {
    // `options.fetch ?? globalThis.fetch` uses ?? so null/undefined both fall through to
    // globalThis.fetch (which exists in Node 18+). Pass a non-nullish non-function
    // value (e.g. the number 0) to force the `typeof fetchImpl !== "function"` branch.
    const provider = createHttpOmegaSecretProvider({
      id: "http-provider",
      endpoint: "https://vault.example.com/secrets",
      fetch: (0 as unknown) as typeof fetch
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "X" });
    expect(resolution.evidence.status).toBe("failed");
    expect(resolution.evidence.summary).toContain("fetch is unavailable");
  });

  it("forwards expiresAt and version from a successful response", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            value: "versioned-secret",
            version: "v3",
            expiresAt: "2099-01-01T00:00:00Z"
          })
        )
    } as Response);

    const provider = createHttpOmegaSecretProvider({
      id: "http-provider",
      endpoint: "https://vault.example.com/secrets",
      fetch: mockFetch
    });
    const resolution = await resolveOmegaSecretReference(provider, { name: "VER" });
    expect(resolution.value).toBe("versioned-secret");
    expect(resolution.evidence.version).toBe("v3");
    expect(resolution.evidence.expiresAt).toBe("2099-01-01T00:00:00Z");
  });
});

// ---------------------------------------------------------------------------
// resolveOmegaSecretReference — cross-cutting invariants
// ---------------------------------------------------------------------------
describe("resolveOmegaSecretReference", () => {
  it("returns invalid status when the reference names a different providerId", async () => {
    const provider = createStaticOmegaSecretProvider({ id: "store-a", values: { KEY: "val" } });
    const resolution = await resolveOmegaSecretReference(provider, { name: "KEY", providerId: "store-b" });
    expect(resolution.evidence.status).toBe("invalid");
    expect(resolution.value).toBeUndefined();
  });

  it("includes resolvedAt evidence on a successful resolution", async () => {
    const provider = createStaticOmegaSecretProvider({ values: { KEY: "val" } });
    const resolution = await resolveOmegaSecretReference(provider, { name: "KEY" });
    expect(resolution.evidence.resolvedAt).toBeDefined();
    // Must be a valid ISO timestamp.
    expect(Date.parse(resolution.evidence.resolvedAt!)).toBeGreaterThan(0);
  });

  it("does NOT include resolvedAt when resolution fails", async () => {
    const provider = createStaticOmegaSecretProvider({ values: {} });
    const resolution = await resolveOmegaSecretReference(provider, { name: "MISSING" });
    expect(resolution.evidence.resolvedAt).toBeUndefined();
  });

  it("includes latencyMs in evidence (non-negative number)", async () => {
    const provider = createStaticOmegaSecretProvider({ values: { K: "v" } });
    const resolution = await resolveOmegaSecretReference(provider, { name: "K" });
    expect(typeof resolution.evidence.latencyMs).toBe("number");
    expect(resolution.evidence.latencyMs).toBeGreaterThanOrEqual(0);
  });

  /**
   * Non-persistence guarantee: the `value` field is ONLY present on the
   * `OmegaSecretResolution` object returned by resolveOmegaSecretReference.
   * It must NOT be stored in the `evidence` field (which is what would be
   * persisted to logs/traces). The evidence carries provenance metadata but
   * never the raw secret.
   */
  it("never embeds the secret value inside the evidence record (non-persistence guarantee)", async () => {
    const provider = createStaticOmegaSecretProvider({ values: { SECRET: "ultra-secret-value" } });
    const resolution = await resolveOmegaSecretReference(provider, { name: "SECRET" });
    // The resolution object itself carries the value for in-memory use.
    expect(resolution.value).toBe("ultra-secret-value");
    // But the evidence record (safe to log/persist) must NOT contain the raw value.
    const evidenceJson = JSON.stringify(resolution.evidence);
    expect(evidenceJson).not.toContain("ultra-secret-value");
  });

  it("uses the caller-supplied resolvedAt when provided", async () => {
    const provider = createStaticOmegaSecretProvider({ values: { K: "v" } });
    const fixedAt = "2020-01-01T00:00:00Z";
    const resolution = await resolveOmegaSecretReference(provider, { name: "K" }, { resolvedAt: fixedAt });
    expect(resolution.evidence.resolvedAt).toBe(fixedAt);
  });
});

// ---------------------------------------------------------------------------
// evaluateOmegaSecretLeasePolicy
// ---------------------------------------------------------------------------
describe("evaluateOmegaSecretLeasePolicy", () => {
  // Build a synthetic resolved evidence record for policy tests.
  function makeEvidence(overrides: Partial<{
    status: string;
    resolvedAt: string;
    expiresAt: string;
    version: string;
    providerId: string;
    providerKind: string;
  }> = {}) {
    return {
      providerId: overrides.providerId ?? "static",
      providerKind: overrides.providerKind ?? "static",
      name: "SECRET",
      status: (overrides.status ?? "resolved") as import("./index.js").OmegaSecretResolutionStatus,
      resolvedAt: overrides.resolvedAt,
      expiresAt: overrides.expiresAt,
      version: overrides.version,
      latencyMs: 1,
      summary: "test evidence"
    };
  }

  it("returns ready when all resolved evidence passes with no policy constraints", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([makeEvidence()]);
    expect(evaluation.status).toBe("ready");
    expect(evaluation.failed).toBe(0);
    expect(evaluation.checkedSecrets).toBe(1);
  });

  it("returns blocked when a secret has a non-resolved status", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([makeEvidence({ status: "missing" })]);
    expect(evaluation.status).toBe("blocked");
    expect(evaluation.failed).toBeGreaterThan(0);
  });

  it("returns blocked when the resolved_age exceeds maxAgeMs", () => {
    const resolvedAt = new Date(Date.now() - 10_000).toISOString(); // 10s ago
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ resolvedAt })],
      { maxAgeMs: 5_000 } // 5s limit
    );
    expect(evaluation.status).toBe("blocked");
    const ageFinding = evaluation.findings.find((f) => f.kind === "resolved_age");
    expect(ageFinding?.status).toBe("failed");
    expect(ageFinding?.ageMs).toBeGreaterThan(5_000);
  });

  it("returns ready when the resolved_age is within maxAgeMs", () => {
    const resolvedAt = new Date(Date.now() - 1_000).toISOString(); // 1s ago
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ resolvedAt })],
      { maxAgeMs: 60_000 } // 60s limit
    );
    expect(evaluation.status).toBe("ready");
    const ageFinding = evaluation.findings.find((f) => f.kind === "resolved_age");
    expect(ageFinding?.status).toBe("passed");
  });

  it("returns blocked when requireVersion is true and version is absent", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([makeEvidence()], { requireVersion: true });
    expect(evaluation.status).toBe("blocked");
    const versionFinding = evaluation.findings.find((f) => f.kind === "version");
    expect(versionFinding?.status).toBe("failed");
  });

  it("returns ready when requireVersion is true and version is present", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ version: "v2" })],
      { requireVersion: true }
    );
    expect(evaluation.status).toBe("ready");
    const versionFinding = evaluation.findings.find((f) => f.kind === "version");
    expect(versionFinding?.status).toBe("passed");
  });

  it("returns blocked when requireExpiresAt is true and expiresAt is absent", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([makeEvidence()], { requireExpiresAt: true });
    expect(evaluation.status).toBe("blocked");
  });

  it("returns blocked when the secret has expired (ttl < 0)", () => {
    const expiresAt = new Date(Date.now() - 1_000).toISOString(); // already expired
    // requireExpiresAt:true is needed to trigger the expiryFindings code path;
    // without it the policy never calls secretLeaseExpiryFindings.
    const evaluation = evaluateOmegaSecretLeasePolicy([makeEvidence({ expiresAt })], { requireExpiresAt: true });
    // The expires_at check should fail because the lease has already expired.
    const expFinding = evaluation.findings.find((f) => f.kind === "expires_at");
    expect(expFinding?.status).toBe("failed");
    expect(evaluation.status).toBe("blocked");
  });

  it("returns review_required (not blocked) when within renewWithinMs window", () => {
    const expiresAt = new Date(Date.now() + 30_000).toISOString(); // 30s away
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ expiresAt })],
      { renewWithinMs: 60_000 } // 60s renewal window
    );
    expect(evaluation.status).toBe("review_required");
    expect(evaluation.failed).toBe(0);
    expect(evaluation.warnings).toBeGreaterThan(0);
    const renewFinding = evaluation.findings.find((f) => f.kind === "renewal_window");
    expect(renewFinding?.status).toBe("warning");
  });

  it("returns ready when outside the renewWithinMs window", () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString(); // 1h away
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ expiresAt })],
      { renewWithinMs: 60_000 } // 60s renewal window
    );
    expect(evaluation.status).toBe("ready");
    const renewFinding = evaluation.findings.find((f) => f.kind === "renewal_window");
    expect(renewFinding?.status).toBe("passed");
  });

  it("returns blocked when providerIds policy excludes the actual providerId", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ providerId: "store-a" })],
      { providerIds: ["store-b"] }
    );
    expect(evaluation.status).toBe("blocked");
    const pidFinding = evaluation.findings.find((f) => f.kind === "provider_id");
    expect(pidFinding?.status).toBe("failed");
  });

  it("returns blocked when providerKinds policy excludes the actual providerKind", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ providerKind: "static" })],
      { providerKinds: ["http"] }
    );
    expect(evaluation.status).toBe("blocked");
    const kindFinding = evaluation.findings.find((f) => f.kind === "provider_kind");
    expect(kindFinding?.status).toBe("failed");
  });

  it("returns ready for zero checked secrets (vacuously ok)", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([]);
    expect(evaluation.status).toBe("ready");
    expect(evaluation.checkedSecrets).toBe(0);
  });

  it("assigns a stable deterministic id to findings", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([makeEvidence()]);
    expect(typeof evaluation.id).toBe("string");
    expect(evaluation.id.length).toBeGreaterThan(0);
    for (const finding of evaluation.findings) {
      expect(typeof finding.id).toBe("string");
      expect(finding.id.length).toBeGreaterThan(0);
    }
  });

  it("includes a human-readable summary string", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([makeEvidence()]);
    expect(typeof evaluation.summary).toBe("string");
    expect(evaluation.summary.length).toBeGreaterThan(0);
  });

  it("uses the caller-supplied evaluatedAt timestamp", () => {
    const fixedAt = "2020-06-01T12:00:00Z";
    const evaluation = evaluateOmegaSecretLeasePolicy(
      [makeEvidence({ resolvedAt: fixedAt })],
      {},
      { evaluatedAt: fixedAt }
    );
    expect(evaluation.evaluatedAt).toBe(fixedAt);
  });
});

// ---------------------------------------------------------------------------
// summarizeOmegaSecretLeasePolicyEvaluation
// ---------------------------------------------------------------------------
describe("summarizeOmegaSecretLeasePolicyEvaluation", () => {
  it("returns a plain JsonObject with the essential fields", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([]);
    const summary = summarizeOmegaSecretLeasePolicyEvaluation(evaluation);
    expect(typeof summary).toBe("object");
    expect(summary).not.toBeNull();
    expect(typeof summary["id"]).toBe("string");
    expect(typeof summary["status"]).toBe("string");
    expect(typeof summary["checkedSecrets"]).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// formatOmegaSecretLeasePolicyEvaluation
// ---------------------------------------------------------------------------
describe("formatOmegaSecretLeasePolicyEvaluation", () => {
  it("returns a multi-line string including status, policy, and counts", () => {
    const evaluation = evaluateOmegaSecretLeasePolicy([]);
    const formatted = formatOmegaSecretLeasePolicyEvaluation(evaluation);
    expect(typeof formatted).toBe("string");
    expect(formatted).toContain("ready");
    expect(formatted).toContain("Checked secrets");
  });
});
