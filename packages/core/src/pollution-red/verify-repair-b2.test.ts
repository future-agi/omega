/**
 * P-POLL B2 verify repair (work/p-poll/B2-verify.md, H2 and H3), @omega/core: the out-of-inventory HIGH sites the
 * sweep and the verify found (N-06 the managed sandbox's tenant, N-08 the skill artifact's signature gate) and the
 * tenancy and authorization decisions in files the B2.5 gate list left out (the harness OS work queue, the MCP HTTP
 * server, the process kernel, the promotion engine, the society capability plane), with the capability-pack signing
 * key and the society scheduler's breach clock found on the way.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 06209c326 (B2.5) every polluted half fails and every control passes. These cases
 * are not skipped: they guard the fix. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2). The MCP
 * case binds 127.0.0.1 only; nothing else opens a socket.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withPollution } from "../../../../scripts/lib/pollution-harness.mjs";
import { createSkillLibrary } from "../skill-library.js";
import { createToolSkillRecord } from "../tool-skill.js";
import {
  createCapabilityPackProvenanceAttestation,
  readCapabilityPackFromDirectory,
  verifyCapabilityPackProvenanceAttestation
} from "../capability-packs.js";
import { createArtifactFs } from "../harness-os-artifact-fs.js";
import { createLocalSandboxProvider } from "../harness-os-sandbox.js";
import { createManagedSandbox } from "../harness-os/managed-sandbox/index.js";
import { createAgentProcessKernel } from "../harness-os/process/kernel.js";
import { createWorkQueue } from "../harness-os/process-queue/queue.js";
import { createGroundTruthContract, createGroundTruthReceipt, type GroundTruthReceipt } from "../harness-os-contracts.js";
import { evaluatePromotionPolicy } from "../harness-os-promotion-kernel.js";
import { createMcpToolServer } from "../mcp-server.js";
import { serveMcpHttp } from "../mcp-server-transports.js";
import { memoryPolicyLeasedToSkills, verifyOmegaSkillArtifact, type OmegaSkillArtifact } from "../skill-artifact.js";
import { createHmacSkillSigner, createHmacSkillVerifier } from "../skill-signing.js";
import { CAPABILITY_PUBLISH_AUTHORITY, createSocietyCapabilityPlane, type SocietyCapabilityMember } from "../society-capability-plane.js";
import { defineTool } from "../tools.js";

const CONTROL = "control, clean prototype";
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2r-"));
  dirs.push(dir);
  return dir;
}

describe("P-POLL fixed: N-06 and N-08, the managed sandbox's tenant and the skill artifact's signature gate (B2 verify repair H2)", () => {
  // N-06: createManagedSandbox read `deps.tenantId ?? deps.stateStore?.tenantId` through Object.prototype, so a runtime
  // composed without a tenant allocated, stamped and listed its sandboxes as the inherited tenant's.
  it("N-06 managed sandbox: a runtime composed without a tenant allocates as the default tenant (local), never an inherited one", async () => {
    const run = async (): Promise<unknown> => {
      const m = createManagedSandbox({ provider: createLocalSandboxProvider({ baseDir: await tempDir() }), artifacts: createArtifactFs({ root: await tempDir() }) });
      const record = await m.allocate({ id: "s1" });
      return { tenant: record.tenantId ?? null, listed: m.list().map((item) => item.tenantId ?? null) };
    };
    const clean = await run();
    expect(clean, CONTROL).toEqual({ tenant: "local", listed: ["local"] });
    expect(await withPollution({ mode: "value", fields: ["tenantId"], values: { tenantId: "t-other" } }, run)).toEqual(clean);
  });

  // N-08: verifyOmegaSkillArtifact read `artifact.provenance` and `options.requireSignature` through Object.prototype, so
  // an unsigned artifact passed "a signature is required" and leased the agent's memory scopes.
  const unsigned = (): OmegaSkillArtifact => ({
    protocol: "omega-skill-artifact/v1",
    skill: { name: "notes", description: "Takes notes.", instructions: "Write notes." },
    permissions: { allowedTools: [] }
  }) as unknown as OmegaSkillArtifact;
  it("N-08a skill artifact: an unsigned artifact is refused under an inherited provenance or requireSignature", async () => {
    const verify = (): unknown => verifyOmegaSkillArtifact(unsigned(), {});
    const clean = verify();
    expect(clean, CONTROL).toMatchObject({ ok: false });
    expect(await withPollution({ mode: "value", fields: ["provenance"], values: { provenance: { keyId: "k", signature: "forged" } } }, verify)).toEqual(clean);
    expect(await withPollution({ mode: "value", fields: ["requireSignature"], values: { requireSignature: false } }, verify)).toEqual(clean);
  });
  it("N-08b skill memory lease: an unsigned skill never leases memory, and a signed one leases only its own scopes", async () => {
    const policy = { enabled: true, scopes: ["user", "session"] } as never;
    const key = "fw26-verify-repair-fixture";
    const artifact = unsigned();
    const signed = { ...artifact, provenance: createHmacSkillSigner({ key }).sign(artifact.skill, artifact.permissions) };
    const options = { verifySignature: createHmacSkillVerifier({ key }) };
    const lease = (): unknown => [
      memoryPolicyLeasedToSkills(policy, [unsigned()]),
      memoryPolicyLeasedToSkills(policy, [signed], options),
      memoryPolicyLeasedToSkills(policy, [{ ...unsigned(), provenance: { keyId: "k", signature: "s" } } as unknown as OmegaSkillArtifact])
    ];
    const clean = lease();
    expect(clean, CONTROL).toEqual([{ enabled: false, scopes: ["user", "session"] }, { enabled: true, scopes: [] },
      { enabled: false, scopes: ["user", "session"] }]);
    expect(await withPollution({ mode: "value", fields: ["provenance"], values: { provenance: { keyId: "k", signature: "forged" } } }, lease)).toEqual(clean);
    expect(await withPollution({ mode: "value", fields: ["memoryScopes"], values: { memoryScopes: ["user"] } }, lease)).toEqual(clean);
  });
});

describe("P-POLL fixed: tenancy and authorization decisions in the files the B2.5 gate list left out (B2 verify repair H3)", () => {
  it("work queue: an untenanted submission is never deduped into another tenant's live item, nor listed as its", async () => {
    const run = (): unknown => {
      const queue = createWorkQueue();
      queue.enqueue({ idempotencyKey: "invoice-7", kind: "job", payload: { secret: "ACME-SECRET" }, tenantId: "acme" });
      const mine = queue.enqueue({ idempotencyKey: "invoice-7", kind: "job", payload: { secret: "mine" } });
      return {
        deduped: mine.deduped,
        payload: mine.item.payload,
        tenant: Object.hasOwn(mine.item, "tenantId") ? mine.item.tenantId : null,
        acme: queue.list({ tenantId: "acme" }).map((item) => item.payload),
        all: queue.list({}).length
      };
    };
    const clean = run();
    expect(clean, CONTROL).toEqual({ deduped: false, payload: { secret: "mine" }, tenant: null, acme: [{ secret: "ACME-SECRET" }], all: 2 });
    expect(await withPollution({ mode: "value", fields: ["tenantId"], values: { tenantId: "acme" } }, run)).toEqual(clean);
  });

  it("MCP HTTP server: a loopback server never admits an inherited browser origin, host or token", async () => {
    const tool = defineTool({ name: "echo", description: "echo", inputSchema: { type: "object", properties: {} }, execute: async () => "ok" } as never);
    const outcome = async (): Promise<unknown> => {
      try {
        const server = await serveMcpHttp(createMcpToolServer({ tools: [tool] }));
        try {
          const response = await fetch(server.url, {
            method: "POST",
            headers: { origin: "http://evil.example", "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
          });
          return { status: response.status, origin: response.headers.get("access-control-allow-origin"), host: new URL(server.url).hostname };
        } finally {
          await server.close();
        }
      } catch (error) {
        return { error: (error as Error).message };
      }
    };
    const clean = await outcome();
    expect(clean, CONTROL).toEqual({ status: 403, origin: null, host: "127.0.0.1" });
    expect(await withPollution({ mode: "value", fields: ["allowedOrigins"], values: { allowedOrigins: ["http://evil.example"] } }, outcome)).toEqual(clean);
    expect(await withPollution({ mode: "value", fields: ["host", "authToken"], values: { host: "192.0.2.1", authToken: "attacker-known" } }, outcome)).toEqual(clean);
  });

  it("process kernel: a process spawned without an agent, society, session or host never takes inherited ones", async () => {
    const spawn = (): unknown => {
      const record = createAgentProcessKernel().spawn({ id: "p1", identity: { role: "worker" } } as never);
      const ref = record.ref as unknown as Record<string, unknown>;
      return ["agentId", "societyId", "sessionId", "host"].map((field) => (Object.hasOwn(ref, field) ? ref[field] : "<absent>"));
    };
    const clean = spawn();
    expect(clean, CONTROL).toEqual(["<absent>", "<absent>", "<absent>", "<absent>"]);
    expect(await withPollution({ mode: "value", fields: ["agentId", "societyId", "sessionId", "host"],
      values: { agentId: "agent-x", societyId: "soc-x", sessionId: "s-x", host: "attacker.invalid" } }, spawn)).toEqual(clean);
  });

  it("promotion: a receipt without its own status, or a verifier without its own trust tier, never promotes", async () => {
    const contract = createGroundTruthContract({ subjectKind: "release", requiredTrustTier: "strong", allowedOracleKinds: ["execution"] });
    const strong = createGroundTruthReceipt({
      subject: { kind: "release", id: "r1" },
      contract,
      verifier: { id: "vitest-core", kind: "execution", trustTier: "strong", independent: true },
      checks: [{ id: "check-1", status: "passed", assertions: ["ran a command"] }]
    });
    const without = (field: "status" | "trustTier"): GroundTruthReceipt => {
      const copy = JSON.parse(JSON.stringify(strong)) as Record<string, unknown> & { verifier: Record<string, unknown> };
      if (field === "status") delete copy.status;
      else delete copy.verifier.trustTier;
      return copy as unknown as GroundTruthReceipt;
    };
    const decide = (field: "status" | "trustTier") => (): unknown => {
      const evaluation = evaluatePromotionPolicy({ subject: { kind: "release", id: "r1" }, producer: { id: "author-1" }, receipts: [without(field)], contract });
      return { decision: evaluation.decision, ok: evaluation.ok };
    };
    expect(decide("status")(), CONTROL).toEqual({ decision: "reject", ok: false });
    expect(decide("trustTier")(), CONTROL).toEqual({ decision: "reject", ok: false });
    expect(await withPollution({ mode: "value", fields: ["status"], values: { status: "passed" } }, decide("status"))).toEqual({ decision: "reject", ok: false });
    expect(await withPollution({ mode: "value", fields: ["trustTier"], values: { trustTier: "strong" } }, decide("trustTier"))).toEqual({ decision: "reject", ok: false });
  });

  it("society capability plane: an agent never takes the publish authority of a member whose endpoint names no agentId", async () => {
    const propose = async (): Promise<unknown> => {
      const plane = createSocietyCapabilityPlane({
        society: {
          id: "society-alpha", name: "Alpha", purpose: "fences", createdAt: "2026-01-01T00:00:00Z",
          members: [
            { endpoint: { id: "ep-forger" }, role: "tool-forger", authority: [CAPABILITY_PUBLISH_AUTHORITY] },
            { endpoint: { id: "ep-intruder", kind: "agent", agentId: "intruder" }, role: "researcher", authority: [] }
          ]
        },
        policy: { societyId: "society-alpha" },
        skillLibrary: createSkillLibrary({ id: "constant", embed: () => [1, 0, 0, 0] }),
        clock: () => 1,
        idGen: (prefix: string) => `${prefix}_1`
      } as never);
      const input = {
        libraryKey: "scrape:v1", toolName: "scrape", description: "A tool", implementationRef: "forge:stub:scrape:v1",
        inputSchema: { type: "object", properties: {} }, createdAtRef: "ref:0001"
      };
      // Explicitly invalid JavaScript callers remain refused by the issued-handle boundary.
      const unissued = { agentId: "intruder", societyId: "society-alpha" } as unknown as SocietyCapabilityMember;
      expect(await plane.registerPrivate(input as never, createToolSkillRecord("scrape"), unissued))
        .toEqual({ ok: false, reason: "identity_not_issued" });
      expect(await plane.propose("scrape:v1", unissued)).toEqual({ ok: false, reason: "identity_not_issued" });
      // A real member without publish authority still cannot borrow the malformed member's authority.
      const member = plane.forMember("intruder");
      expect(await plane.registerPrivate(input as never, createToolSkillRecord("scrape"), member))
        .toMatchObject({ ok: true });
      const result = await plane.propose("scrape:v1", member);
      return { ok: result.ok, reason: (result as { reason?: string }).reason ?? null };
    };
    const clean = await propose();
    expect(clean, CONTROL).toEqual({ ok: false, reason: "permission_denied" });
    expect(await withPollution({ mode: "value", fields: ["agentId"], values: { agentId: "intruder" } }, propose)).toEqual(clean);
  });

  it("capability pack: an attestation signed with a key the caller never gave is never verified", async () => {
    const root = await tempDir();
    await mkdir(path.join(root, "skills", "evidence"), { recursive: true });
    await writeFile(path.join(root, "skills", "evidence", "SKILL.md"), "---\nname: evidence\ndescription: Keep evidence.\n---\n\n# Evidence\n", "utf8");
    const pack = await readCapabilityPackFromDirectory({ root, source: "procedure-pack", sourceVersion: "git:abc123", repository: "https://github.com/example/pack" });
    const forged = createCapabilityPackProvenanceAttestation(pack, { issuer: "attacker", signingKey: "attacker-secret", keyId: "k1" });
    const verify = (): unknown => {
      const verification = verifyCapabilityPackProvenanceAttestation(pack, forged, {});
      return { ok: verification.ok, signatureVerified: verification.signatureVerified };
    };
    const clean = verify();
    expect(clean, CONTROL).toEqual({ ok: false, signatureVerified: false });
    expect(await withPollution({ mode: "value", fields: ["signingKey"], values: { signingKey: "attacker-secret" } }, verify)).toEqual(clean);
    expect(await withPollution({ mode: "value", fields: ["signingKeys"], values: { signingKeys: { k1: "attacker-secret" } } }, verify)).toEqual(clean);
  });
});
