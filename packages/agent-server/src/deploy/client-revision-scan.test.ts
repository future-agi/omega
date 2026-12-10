import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// Deterministic fixtures only: a fake fetch answering the EE control plane's revision SBOM and vulnerability routes
// (getWorkspaceDeploymentRevisionSbom, getWorkspaceDeploymentRevisionVulnerabilities). No network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const SBOM_URL = `${BASE}/workspace/deployments/${ID}/revisions/3/sbom`;
const VULNS_URL = `${BASE}/workspace/deployments/${ID}/revisions/3/vulnerabilities`;

interface Call { readonly url: string; readonly init: RequestInit }

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) };
}

function json(value: unknown, status = 200, type = "application/json"): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": type } });
}

async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

function cyclonedx(components = 2): Record<string, unknown> {
  return {
    bomFormat: "CycloneDX", specVersion: "1.5", version: 1, serialNumber: "urn:uuid:0123abcd-0123-5abc-8def-0123456789ab",
    metadata: { timestamp: "2026-11-18T10:00:00Z", properties: [{ name: "omega:os-inventory", value: "collected" }] },
    components: Array.from({ length: components }, (_, index) => ({ type: "library", name: `pkg-${index}`, version: `1.0.${index}`, "bom-ref": `pkg:npm/pkg-${index}@1.0.${index}`, purl: `pkg:npm/pkg-${index}@1.0.${index}` })),
    dependencies: []
  };
}

function vulnerabilityReport(): Record<string, unknown> {
  return {
    schemaVersion: "omega-workspace-deployments/v1", request_id: `req_${"0".repeat(32)}`, format: "omega-vulns/1",
    mirror: { source: "osv.dev npm export", date: "2026-11-17", sha256: "a".repeat(64), ageDays: 1, stale: false },
    scanned: { runtime: 10, project: 20, unparsed: 0 },
    findings: [
      { id: "GHSA-low", aliases: [], package: "left-pad", version: "1.0.0", layer: "project", severity: "LOW", fixed: "1.0.1", summary: "low one" },
      { id: "GHSA-crit", aliases: ["CVE-2026-0001"], package: "lodash", version: "4.17.0", layer: "runtime", severity: "CRITICAL", fixed: null, summary: null }
    ],
    os: {
      os: { id: "debian", versionId: "12" },
      findings: [{ id: "DSA-1", aliases: [], ecosystem: "Debian:12", package: "libssl3", version: "3.0.1", source: "openssl", matchedOn: "source", sourceVersion: "3.0.1-1", severity: "HIGH", fixed: "3.0.2", summary: "tls" }],
      scanned: 100, skipped: 1, skippedBy: { unknownEcosystem: 0, notCollected: 1, unparsedVersion: 0 },
      mirrors: [{ ecosystem: "Debian", status: "loaded", source: "osv.dev", date: "2026-11-17", sha256: "b".repeat(64) }, { ecosystem: "Alpine", status: "not_collected" }]
    }
  };
}

describe("DeploymentClient.revisionSbom", () => {
  it("GETs the revision's CycloneDX SBOM once, with the bearer, no Idempotency-Key and no redirect", async () => {
    const { calls, client } = recorder(() => json(cyclonedx(), 200, "application/vnd.cyclonedx+json; version=1.5"));
    const sbom = await client.revisionSbom(ID, 3);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(SBOM_URL);
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("error");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("idempotency-key")).toBeNull();
    expect(headers.get("accept")).toContain("application/vnd.cyclonedx+json");
    expect(sbom.format).toBe("CycloneDX");
    expect(sbom.specVersion).toBe("1.5");
    expect(sbom.osInventory).toBe("collected");
    expect(sbom.components).toEqual([
      { type: "library", name: "pkg-0", version: "1.0.0", bomRef: "pkg:npm/pkg-0@1.0.0" },
      { type: "library", name: "pkg-1", version: "1.0.1", bomRef: "pkg:npm/pkg-1@1.0.1" }
    ]);
    expect(sbom.document).toEqual(cyclonedx());
  });

  it("reads an SBOM above the 1 MiB answer cap, up to its own 16 MiB bound", async () => {
    const big = cyclonedx(12_000);
    expect(JSON.stringify(big).length).toBeGreaterThan(1_048_576);
    const { client } = recorder(() => json(big));
    expect((await client.revisionSbom(ID, 3)).components).toHaveLength(12_000);
  });

  it("refuses an SBOM larger than 16 MiB as too large, naming the bound", async () => {
    const huge = `{"pad":"${"x".repeat(16 * 1_048_576)}"}`;
    const { client } = recorder(() => new Response(huge, { status: 200, headers: { "content-type": "application/json" } }));
    const error = await failure(client.revisionSbom(ID, 3));
    expect(error.code).toBe("invalid_response");
    expect(error.message).toContain("16 MiB");
  });

  it.each([
    ["bomFormat", { ...cyclonedx(), bomFormat: "SPDX" }],
    ["specVersion", { ...cyclonedx(), specVersion: "1.4" }],
    ["components", { ...cyclonedx(), components: {} }],
    ["component name", { ...cyclonedx(), components: [{ type: "library", version: "1", "bom-ref": "x" }] }],
    ["metadata", { ...cyclonedx(), metadata: null }],
    ["serialNumber uppercase", { ...cyclonedx(), serialNumber: "urn:uuid:0123ABCD-0123-5ABC-8DEF-0123456789AB" }],
    ["serialNumber v4", { ...cyclonedx(), serialNumber: "urn:uuid:0123abcd-0123-4abc-8def-0123456789ab" }],
    ["serialNumber variant", { ...cyclonedx(), serialNumber: "urn:uuid:0123abcd-0123-5abc-cdef-0123456789ab" }],
    ["serialNumber filler", { ...cyclonedx(), serialNumber: `urn:uuid:${"x".repeat(36)}` }],
    ["array", []]
  ])("refuses a bad shape (%s) as an invalid response", async (_label, body) => {
    const { client } = recorder(() => json(body));
    const error = await failure(client.revisionSbom(ID, 3));
    expect(error.code).toBe("invalid_response");
    expect(error.message).toContain("invalid");
  });

  it.each([[0], [-1], [1.5], [Number.NaN], ["3" as unknown as number]])("validates revision %s before any request", async (revision) => {
    const { calls, client } = recorder(() => json(cyclonedx()));
    expect((await failure(client.revisionSbom(ID, revision))).code).toBe("invalid_request");
    expect((await failure(client.revisionVulnerabilities(ID, revision))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("validates the deployment id before any request", async () => {
    const { calls, client } = recorder(() => json(cyclonedx()));
    expect((await failure(client.revisionSbom("../x", 1))).code).toBe("invalid_request");
    expect((await failure(client.revisionVulnerabilities("a/b", 1))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("reports a 404 with the server's code, sent once and never retried", async () => {
    const { calls, client } = recorder(() => json({ error: { code: "not_found", message: `no sbom ${TOKEN}` } }, 404));
    const error = await failure(client.revisionSbom(ID, 3));
    expect(calls).toHaveLength(1);
    expect(error.code).toBe("not_found");
    expect(error.serverCode).toBe("not_found");
    expect(error.status).toBe(404);
    expect(error.message).not.toContain(TOKEN);
  });

  it("words an SBOM 404 with the contract's cases: no SBOM, image gone or unreadable", async () => {
    const { client } = recorder(() => json({ error: { code: "not_found", message: "none" } }, 404));
    const error = await failure(client.revisionSbom(ID, 3));
    expect(error.message).toContain("(HTTP 404, not_found)");
    expect(error.message).toContain("no such deployment or revision in this workspace, or the revision has no SBOM, its image is no longer on this control plane, or its SBOM cannot be read");
  });
});

describe("DeploymentClient.revisionVulnerabilities", () => {
  it("GETs the omega-vulns/1 report once and keeps only the typed fields", async () => {
    const { calls, client } = recorder(() => json(vulnerabilityReport()));
    const report = await client.revisionVulnerabilities(ID, 3);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(VULNS_URL);
    expect(calls[0]!.init.method).toBe("GET");
    expect(new Headers(calls[0]!.init.headers).get("idempotency-key")).toBeNull();
    expect(report.format).toBe("omega-vulns/1");
    expect(report.mirror).toEqual({ source: "osv.dev npm export", date: "2026-11-17", sha256: "a".repeat(64), ageDays: 1, stale: false });
    expect(report.scanned).toEqual({ runtime: 10, project: 20, unparsed: 0 });
    expect(report.findings.map((item) => item.id)).toEqual(["GHSA-low", "GHSA-crit"]);
    expect(report.findings[1]).toEqual({ id: "GHSA-crit", aliases: ["CVE-2026-0001"], package: "lodash", version: "4.17.0", layer: "runtime", severity: "CRITICAL", fixed: null, summary: null });
    expect(report.os?.os).toEqual({ id: "debian", versionId: "12" });
    expect(report.os?.findings[0]).toMatchObject({ id: "DSA-1", ecosystem: "Debian:12", package: "libssl3", matchedOn: "source", sourceVersion: "3.0.1-1", severity: "HIGH", fixed: "3.0.2" });
    expect(report.os?.mirrors).toHaveLength(2);
    expect(Object.hasOwn(report, "request_id")).toBe(false);
  });

  it("accepts os: null", async () => {
    const { client } = recorder(() => json({ ...vulnerabilityReport(), os: null }));
    expect((await client.revisionVulnerabilities(ID, 3)).os).toBeNull();
  });

  it.each([
    ["format", { ...vulnerabilityReport(), format: "omega-vulns/2" }],
    ["severity", { ...vulnerabilityReport(), findings: [{ id: "x", aliases: [], package: "p", version: "1", layer: "project", severity: "SEVERE", fixed: null, summary: null }] }],
    ["layer", { ...vulnerabilityReport(), findings: [{ id: "x", aliases: [], package: "p", version: "1", layer: "base", severity: "LOW", fixed: null, summary: null }] }],
    ["fixed", { ...vulnerabilityReport(), findings: [{ id: "x", aliases: [], package: "p", version: "1", layer: "project", severity: "LOW", fixed: 1, summary: null }] }],
    ["mirror", { ...vulnerabilityReport(), mirror: { source: "osv.dev npm export" } }],
    ["mirror source", { ...vulnerabilityReport(), mirror: { source: "anything", date: "2026-11-17", sha256: "a", ageDays: 0, stale: false } }],
    ["mirror date", { ...vulnerabilityReport(), mirror: { source: "osv.dev npm export", date: "yesterday", sha256: "a", ageDays: 0, stale: false } }],
    ["mirror sha256", { ...vulnerabilityReport(), mirror: { source: "osv.dev npm export", date: "2026-11-17", sha256: "a".repeat(129), ageDays: 0, stale: false } }],
    ["os mirrors count", (() => { const body = vulnerabilityReport(); const os = body.os as Record<string, unknown>; return { ...body, os: { ...os, mirrors: Array.from({ length: 4 }, () => ({ ecosystem: "Alpine", status: "not_collected" })) } }; })()],
    ["os mirror date", (() => { const body = vulnerabilityReport(); const os = body.os as Record<string, unknown>; return { ...body, os: { ...os, mirrors: [{ ecosystem: "Debian", status: "loaded", source: "osv.dev", date: "17/11/2026", sha256: "b" }] } }; })()],
    ["scanned", { ...vulnerabilityReport(), scanned: { runtime: -1, project: 0, unparsed: 0 } }],
    ["os", { ...vulnerabilityReport(), os: { findings: [] } }],
    ["missing os", (() => { const body = vulnerabilityReport(); delete body.os; return body; })()]
  ])("refuses a bad shape (%s) as an invalid response", async (_label, body) => {
    const { client } = recorder(() => json(body));
    expect((await failure(client.revisionVulnerabilities(ID, 3))).code).toBe("invalid_response");
  });

  // Client caps pending the EE contract: each field is accepted at its bound and refused one over.
  const withNpmFinding = (patch: Record<string, unknown>) => ({ ...vulnerabilityReport(), findings: [{ id: "x", aliases: [], package: "p", version: "1", layer: "project", severity: "LOW", fixed: null, summary: null, ...patch }] });
  const withOsFinding = (patch: Record<string, unknown>) => { const body = vulnerabilityReport(), os = body.os as { findings: Record<string, unknown>[] }; return { ...body, os: { ...os, findings: [{ ...os.findings[0]!, ...patch }] } }; };
  const withOsMirror = (patch: Record<string, unknown>) => { const body = vulnerabilityReport(), os = body.os as Record<string, unknown>; return { ...body, os: { ...os, mirrors: [{ ecosystem: "Debian", status: "loaded", source: "osv.dev", date: "2026-11-17", sha256: "b", ...patch }] } }; };
  const BOUNDS: ReadonlyArray<readonly [string, (size: number) => unknown, number]> = [
    ["finding id", (size) => withNpmFinding({ id: "i".repeat(size) }), 256],
    ["finding alias", (size) => withNpmFinding({ aliases: ["a".repeat(size)] }), 256],
    ["finding alias count", (size) => withNpmFinding({ aliases: Array.from({ length: size }, () => "a") }), 100],
    ["os finding id", (size) => withOsFinding({ id: "i".repeat(size) }), 256],
    ["os finding alias", (size) => withOsFinding({ aliases: ["a".repeat(size)] }), 256],
    ["os finding alias count", (size) => withOsFinding({ aliases: Array.from({ length: size }, () => "a") }), 100],
    ["os finding ecosystem", (size) => withOsFinding({ ecosystem: "e".repeat(size) }), 64],
    ["os mirror source", (size) => withOsMirror({ source: "s".repeat(size) }), 64],
    ["os mirror sha256", (size) => withOsMirror({ sha256: "b".repeat(size) }), 128]
  ];
  it.each(BOUNDS)("accepts %s at its bound", async (_label, build, bound) => {
    const { client } = recorder(() => json(build(bound)));
    expect((await client.revisionVulnerabilities(ID, 3)).format).toBe("omega-vulns/1");
  });
  it.each(BOUNDS)("refuses %s one over its bound", async (_label, build, bound) => {
    const { client } = recorder(() => json(build(bound + 1)));
    expect((await failure(client.revisionVulnerabilities(ID, 3))).code).toBe("invalid_response");
  });

  it("words a vulnerabilities 404 with the contract's cases, sent once", async () => {
    const { calls, client } = recorder(() => json({ error: { code: "not_found", message: "none" } }, 404));
    const error = await failure(client.revisionVulnerabilities(ID, 3));
    expect(calls).toHaveLength(1);
    expect(error.message).toContain("(HTTP 404, not_found)");
    expect(error.message).toContain("no such deployment or revision in this workspace, or the revision has no vulnerability report (no SBOM to scan), or its image is no longer on this control plane");
  });

  it("reports 409 (vulnerability data not configured) with the server's code", async () => {
    const { calls, client } = recorder(() => json({ error: { code: "validation", message: "vulnerability data is not configured" } }, 409));
    const error = await failure(client.revisionVulnerabilities(ID, 3));
    expect(calls).toHaveLength(1);
    expect(error.code).toBe("conflict");
    expect(error.serverCode).toBe("validation");
    // The contract's only 409 here: no "deployment changed or is busy" advice, which fits change routes, not this read.
    expect(error.message).toContain("(HTTP 409, validation): vulnerability data is not configured on this control plane");
    expect(error.message).not.toContain("read it again and retry");
  });

  it("refuses a vulnerability report just over the 1 MiB answer cap, which the SBOM route still takes", async () => {
    const pad = "x".repeat(1_048_576);
    const report = { ...vulnerabilityReport(), pad }, sbom = { ...cyclonedx(), pad };
    for (const body of [report, sbom]) {
      expect(JSON.stringify(body).length).toBeGreaterThan(1_048_576);
      expect(JSON.stringify(body).length).toBeLessThan(1_048_576 + 4_096);
    }
    const vulns = recorder(() => json(report));
    const error = await failure(vulns.client.revisionVulnerabilities(ID, 3));
    expect(vulns.calls).toHaveLength(1);
    expect(error.code).toBe("invalid_response");
    expect(error.message).toContain("larger than 1 MiB");
    const read = recorder(() => json(sbom));
    expect((await read.client.revisionSbom(ID, 3)).components).toHaveLength(2);
  });

  it("does not read an inherited (polluted) field as an answer", async () => {
    const body = vulnerabilityReport();
    delete body.os;
    const proto = Object.prototype as Record<string, unknown>;
    proto.os = null;
    try {
      const { client } = recorder(() => json(body));
      expect((await failure(client.revisionVulnerabilities(ID, 3))).code).toBe("invalid_response");
    } finally { delete proto.os; }
  });
});
