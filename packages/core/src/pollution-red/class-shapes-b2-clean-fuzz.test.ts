/**
 * P-POLL B2 verify repair, H4: on a clean Object.prototype the own-field reads answer what `value[key]` answered before
 * B2 for every shape a caller may pass, not only plain objects: a class instance whose fields are getters on its
 * prototype (an ORM or protobuf model), an `Object.create(base)` option bag, and a mix of own and base fields. A seeded
 * fuzz drives B2's and the repair's read paths in @omega/core with each shape (a durable step's tenancy key, the work
 * queue, the process kernel, the skill artifact gate and memory lease, the promotion engine, the society capability
 * plane and the capability-pack signing options) and hashes every outcome, refusals included, into one SHA-256 per
 * family. The expected digests were printed by this file run against c753cf487's sources (the port tip B2 builds on,
 * before any B2 step); at 06209c326 (B2.5) the durable key family differs. No family calls into @omega/memory.
 *
 * P-POLL B2 close-out verify repair (H1): every family runs a second time with three Proxy shapes (a transparent Proxy
 * over the plain object, one over the class instance, an `Object.create` over one), as its `...Proxy` digest, printed
 * against c753cf487's sources too. At 731c11cef (the close-out head, which read every field of a Proxy as absent) the
 * Proxy digests differ; here a transparent Proxy reads as its target, as it did before B2.
 */
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";
import {
  createCapabilityPackProvenanceAttestation,
  readCapabilityPackFromDirectory,
  verifyCapabilityPackProvenanceAttestation
} from "../capability-packs.js";
import { omegaDurableTaskStepIdempotencyKey } from "../durable-task.js";
import { createGroundTruthContract, createGroundTruthReceipt } from "../harness-os-contracts.js";
import { evaluatePromotionPolicy } from "../harness-os-promotion-kernel.js";
import { createAgentProcessKernel } from "../harness-os/process/kernel.js";
import { createWorkQueue } from "../harness-os/process-queue/queue.js";
import { memoryPolicyLeasedToSkills, verifyOmegaSkillArtifact } from "../skill-artifact.js";
import { createSkillLibrary } from "../skill-library.js";
import { CAPABILITY_PUBLISH_AUTHORITY, createSocietyCapabilityPlane } from "../society-capability-plane.js";
import { createToolSkillRecord } from "../tool-skill.js";

/** The digests this file printed against c753cf487's sources (P_POLL_B2_PRINT=1 prints the current ones). */
const EXPECTED: Readonly<Record<string, string>> = {
  durableKeys: "554843d01761acd9cd6e9d344d661292c5e4b805a410a188fc937d7a2c7e0bf8",
  workQueue: "d340fbb87e771a1e39e910c4caa02ad6c94911e5df36769d366d9d01f3318c7a",
  processKernel: "996060f54135c06743be98a25dcef83da382c6a67aff21ca906f13f7d834b23b",
  // FW26 intentionally repairs signature-required admission; check each outcome, not the old digest.
  skillGate: "fw26-signature-contract",
  promotion: "550496f5230ab255eb8d80f5cacf71eb90e19ebabfc45fed29419396597b5e9e",
  // Exception: both society families follow accepted SOC-N2 7fc35be4de under ruling 713.
  // j-20261028t1104-21512f: 80/60 identical tapes; 29/22 tested publications; no unissued reads.
  // Identity/tested-code/shape controls precede re-recording. The 140-line ledger is
  // pollution-core-r4/audit-3/attribution/seeded-line-ledger.jsonl; no normalization.
  societyPlane: "f6f568cd72738df5ffd97e2aa450ac52a3eabc34d2d4abdba2c298656c28dd52",
  capabilityPack: "8c11eb9f68d160c382bb12051b703973689c2d64d29d83491d86566ab14a0060"
};
/**
 * The Proxy shapes' digests (P-POLL B2 close-out verify repair, H1), printed against c753cf487's sources too: one per
 * family above, in the same order, each checked as that family's `...Proxy` digest.
 */
const EXPECTED_PROXY_IN_FAMILY_ORDER: readonly string[] = [
  "4980da9796bf0cdc627dec770ca1f2afce389741293e9d85ac6030d0e6be9095",
  "02f3d634f395edfe29e6c0e17adb92ff00e06828a4a65bc8e5aec977e792fc4c",
  "79e86a782a18340985c56dfc2f725e5ac91b95919fe20ee4fe96ffeea7f56b1a",
  "fw26-signature-contract",
  "0efb8e86e38bf95a29c912c7a4f1d50b15a8ad0479431b98f2032506f5156c67",
  "c12dca97ec63b0a78f1cdf138bd9661c4fa328730b5d4009e73b54c9f1d9b5f7",
  "258223692ad783a3f3d13efe55a5eaeb80aca87af14b8fe2d72445e193424e6c"
];

const AT = "2026-10-23T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const SHAPES = ["plain", "class", "base", "mixed"] as const;
/**
 * The Proxy shapes (P-POLL B2 close-out verify repair, H1): a transparent Proxy over the plain object (a reactive or
 * Immer-style object), one over the class instance (an ORM-style record), and an `Object.create` over a transparent
 * Proxy. Each family runs a second time with these, as its `...Proxy` digest.
 */
const PROXY_SHAPES = ["proxy", "proxyOverClass", "overProxy"] as const;
type Shape = (typeof SHAPES)[number] | (typeof PROXY_SHAPES)[number];
/**
 * `fields` as the caller's object: plain; a class instance whose fields are getters on its prototype; an
 * `Object.create(base)` with every field on the base; or the first half own and the rest on the base.
 */
function shaped<T extends object>(shape: Shape, fields: Record<string, unknown>): T {
  if (shape === "proxy") return new Proxy({ ...fields }, {}) as T;
  if (shape === "proxyOverClass") return new Proxy(shaped("class", fields), {}) as T;
  if (shape === "overProxy") return Object.create(new Proxy({ ...fields }, {})) as T;
  if (shape === "plain") return { ...fields } as T;
  if (shape === "class") {
    class Model {}
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(Model.prototype, key, { get: () => value, configurable: true, enumerable: false });
    }
    return new Model() as T;
  }
  if (shape === "base") return Object.create({ ...fields }) as T;
  const entries = Object.entries(fields);
  const half = Math.ceil(entries.length / 2);
  return Object.assign(Object.create(Object.fromEntries(entries.slice(half))), Object.fromEntries(entries.slice(0, half))) as T;
}
function someOf(rand: () => number, pool: Readonly<Record<string, readonly unknown[]>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, values] of Object.entries(pool)) if (rand() < 0.55) out[field] = pick(rand, values);
  return out;
}
class Digest {
  private readonly hash = createHash("sha256");
  private readonly lines: string[] = [];
  constructor(private readonly family?: string) {}
  add(value: unknown): void {
    const line = JSON.stringify(value === undefined ? "<undefined>" : value) + "\n";
    this.lines.push(line);
    this.hash.update(line);
  }
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: await run() });
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
    }
  }
  hex(): string {
    if (this.family !== undefined && process.env.PPB_DUMP !== undefined) writeFileSync(`${process.env.PPB_DUMP}/${this.family}.jsonl`, this.lines.join(""));
    return this.hash.digest("hex");
  }
}

function familiesFor(shapes: readonly Shape[]): Record<string, () => Promise<string>> {
  return {
    async durableKeys() {
      const rand = mulberry32(0xb2_d1);
      const digest = new Digest();
      for (let run = 0; run < 60; run += 1) {
        const fields = { scope: pick(rand, ["org", "workspace", "agent"]), ...someOf(rand, { orgId: ["acme", "globex"], workspaceId: ["w1", "w2"], agentId: ["a1"] }) };
        for (const shape of shapes) {
          await digest.addOutcome(() => omegaDurableTaskStepIdempotencyKey({ taskId: "t", epochId: `e${run % 3}`, stepId: "s", tenancy: shaped(shape, fields) }));
        }
      }
      return digest.hex();
    },

    async workQueue() {
      const rand = mulberry32(0xb2_d2);
      const digest = new Digest();
      for (let run = 0; run < 30; run += 1) {
        for (const shape of shapes) {
          let next = 0;
          const queue = createWorkQueue({ mintItemId: () => `item-${next++}`, now: () => 0 } as never);
          await digest.addOutcome(() => {
            const out: unknown[] = [];
            for (let index = 0; index < 4; index += 1) {
              const input = shaped(shape, { idempotencyKey: pick(rand, ["k1", "k2"]), kind: "job", payload: { n: index }, ...someOf(rand, { tenantId: ["acme", "globex"], processId: ["p1"] }) });
              const result = queue.enqueue(input as never);
              out.push({ deduped: result.deduped, id: result.item.id, tenant: result.item.tenantId ?? null, process: result.item.processId ?? null });
            }
            const filter = shaped(shape, someOf(rand, { tenantId: ["acme"], kind: ["job"] }));
            out.push(queue.list(filter as never).map((item) => item.id));
            return out;
          });
        }
      }
      return digest.hex();
    },

    async processKernel() {
      const rand = mulberry32(0xb2_d3);
      const digest = new Digest();
      for (let run = 0; run < 30; run += 1) {
        for (const shape of shapes) {
          await digest.addOutcome(() => {
            const kernel = createAgentProcessKernel({ now: () => Date.parse(AT) } as never);
            const input = shaped(shape, { id: `p${run}`, identity: { role: "worker" }, ...someOf(rand, { agentId: ["a1"], agentName: ["Ada"], societyId: ["soc"], sessionId: ["s1"], traceId: ["t1"], host: ["h1"] }) });
            const record = kernel.spawn(input as never);
            const filter = shaped(shape, someOf(rand, { status: ["starting", "running"], kind: ["agent"] }));
            return { ref: record.ref, listed: kernel.listProcesses(filter as never).map((item) => item.ref.id) };
          });
        }
      }
      return digest.hex();
    },

    async skillGate() {
      const rand = mulberry32(0xb2_d4);
      const digest = new Digest();
      for (let run = 0; run < 30; run += 1) {
        for (const shape of shapes) {
          const permissionFields: Record<string, unknown> = { allowedTools: ["search"], ...someOf(rand, { allowExec: [true, false], memoryScopes: [["user"], ["session", "user"]] }) };
          const permissions = shaped(shape, permissionFields);
          const artifactFields: Record<string, unknown> = { protocol: "omega-skill-artifact/v1", skill: { name: "s", description: "d", instructions: "i" }, permissions,
            ...someOf(rand, { provenance: [{ keyId: "k", signature: "sig" }] }) };
          const artifact = shaped(shape, artifactFields);
          const optionFields = someOf(rand, { requireSignature: [true, false], verifySignature: [() => true, () => false] });
          const options = shaped(shape, optionFields);
          // Independent shape/field oracle: required admission snapshots plain JSON data only.
          // Class/base/mixed/proxy roots fail before provenance checks; explicit opt-out keeps
          // its old shaped reads. Fixture callbacks still cannot satisfy required cryptography.
          const snapshotRejected = optionFields.requireSignature !== false && shape !== "plain";
          const snapshotReason = shape === "proxy" || shape === "proxyOverClass"
            ? "proxies are not plain data" : "expected a plain object or ordinary array";
          const blockedReason = snapshotRejected
            ? `skill artifact snapshot rejected: artifacts[0] at $: ${snapshotReason}`
            : optionFields.requireSignature !== false
              ? artifactFields.provenance === undefined
                ? "unsigned skill artifact (a signature is required for shared installs)"
                : "skill artifact signature verification failed (a built-in cryptographic verifier with a trusted key is required)"
              : artifactFields.provenance !== undefined && typeof optionFields.verifySignature === "function" && !optionFields.verifySignature()
                ? "skill artifact signature verification failed (untrusted key or tampered content)" : undefined;
          const policy = { enabled: true, scopes: ["user", "session"] };
          const outcome = {
            verified: verifyOmegaSkillArtifact(artifact as never, options as never),
            lease: memoryPolicyLeasedToSkills(policy as never, [artifact as never], options as never)
          };
          expect(outcome, `${shape} skill admission ${run}`).toEqual({
            verified: blockedReason === undefined ? { ok: true } : { ok: false, blockedReason,
              ...(snapshotRejected ? { snapshotError: expect.objectContaining({ name: "SkillArtifactSnapshotError",
                code: "SKILL_ARTIFACT_SNAPSHOT_INVALID", artifact: "artifacts[0]", path: "$", message: blockedReason }) } : {}) },
            lease: blockedReason === undefined
              ? { ...policy, scopes: policy.scopes.filter(scope => ((permissionFields.memoryScopes ?? []) as string[]).includes(scope)) }
              : { ...policy, enabled: false }
          });
          digest.add(outcome);
        }
      }
      return digest.hex();
    },

    async promotion() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(AT));
      const rand = mulberry32(0xb2_d5);
      const digest = new Digest();
      const contract = createGroundTruthContract({ subjectKind: "release", requiredTrustTier: "strong", allowedOracleKinds: ["execution"] });
      for (let run = 0; run < 30; run += 1) {
        const receipt = createGroundTruthReceipt({
          subject: { kind: "release", id: "r1" },
          verifier: { id: pick(rand, ["vitest-core", "author-1"]), kind: "execution", trustTier: pick(rand, ["strong", "weak"]), independent: true },
          checks: [{ id: "check-1", status: pick(rand, ["passed", "failed"]), assertions: ["ran"] }]
        });
        for (const shape of shapes) {
          const { verifier, ...rest } = receipt as unknown as Record<string, unknown>;
          const shapedReceipt = shaped(shape, { ...rest, verifier: shaped(shape, verifier as Record<string, unknown>) });
          await digest.addOutcome(() => {
            const evaluation = evaluatePromotionPolicy({ subject: { kind: "release", id: "r1" }, producer: { id: "author-1" }, receipts: [shapedReceipt as never], contract, now: () => AT });
            return { decision: evaluation.decision, codes: evaluation.reasonCodes };
          });
        }
      }
      return digest.hex();
    },

    async societyPlane() {
      const rand = mulberry32(0xb2_d6);
      const digest = new Digest(shapes[0] === "plain" ? "societyPlane" : "societyPlaneProxy");
      for (let run = 0; run < 20; run += 1) {
        for (const shape of shapes) {
          const member = pick(rand, ["agent-a", "agent-b"]);
          const endpointFields = { id: `ep-${member}`, ...(rand() < 0.7 ? { agentId: member } : {}) };
          const endpoint = shaped(shape, endpointFields);
          await digest.addOutcome(async () => {
            let id = 0;
            let testedExecutions = 0;
            const plane = createSocietyCapabilityPlane({
              society: { id: "soc", name: "S", purpose: "p", createdAt: AT, members: [{ endpoint, role: "forger", authority: [CAPABILITY_PUBLISH_AUTHORITY] }] },
              policy: { societyId: "soc" },
              skillLibrary: createSkillLibrary({ id: "constant", embed: () => [1, 0, 0, 0] }),
              runner: { async run(capability: { code: string }, input: unknown) {
                testedExecutions++;
                const execute = new Function("input", `${capability.code}\nreturn run(input);`) as (value: unknown) => unknown;
                return execute(input);
              } },
              clock: () => 1,
              idGen: (prefix: string) => `${prefix}_${id++}`
            } as never);
            const agentId = pick(rand, ["agent-a", "agent-b"]);
            // These are exactly the original draws, in the original order. No draw
            // depends on the outcome of a contract check or on handle issuance.
            const ctx = shaped(shape, { agentId, ...someOf(rand, { societyId: ["soc", "other"] }) });
            let reads = 0;
            const unissued = new Proxy(ctx, {
              get(target, key, receiver) { reads++; return Reflect.get(target, key, receiver); },
              getOwnPropertyDescriptor(target, key) { reads++; return Reflect.getOwnPropertyDescriptor(target, key); },
              getPrototypeOf(target) { reads++; return Reflect.getPrototypeOf(target); },
              ownKeys(target) { reads++; return Reflect.ownKeys(target); },
              has(target, key) { reads++; return Reflect.has(target, key); }
            });
            const input = { libraryKey: "t:v1", toolName: "t", description: "d", implementationRef: "forge:stub:t:v1", inputSchema: { type: "object", properties: {} }, createdAtRef: "ref:1" };
            const summary = (result: { ok: boolean; reason?: string }) => ({ ok: result.ok, reason: result.reason ?? null });
            const refusedRegister = summary(await plane.registerPrivate(input, createToolSkillRecord("t"), unissued as never));
            const refusedPropose = summary(await plane.propose("t:v1", unissued as never));
            expect(refusedRegister).toEqual({ ok: false, reason: "identity_not_issued" });
            expect(refusedPropose).toEqual({ ok: false, reason: "identity_not_issued" });
            expect(reads).toBe(0);
            // The endpoint retains its original shape; forMember must actually read
            // it, including a class/base getter or a transparent Proxy's descriptor.
            let handle;
            try { handle = plane.forMember(agentId); }
            catch (error) {
              expect(endpointFields.agentId === agentId, "a declared member must get a handle through every endpoint shape").toBe(false);
              expect(String(error)).toBe(`Error: SocietyCapabilityPlane: "${agentId}" is not a member of society "soc".`);
              return { refusedRegister, refusedPropose, reads, member: false };
            }
            expect(endpointFields.agentId === agentId, "no handle for an absent or different member").toBe(true);
            const registered = await handle.registerPrivate(input, createToolSkillRecord("t"));
            expect(registered.ok).toBe(true);
            const untested = summary(await handle.propose("t:v1"));
            expect(untested).toEqual({ ok: false, reason: "no_tests" });
            expect(testedExecutions).toBe(0);
            const tested = await handle.registerPrivate({ ...input, libraryKey: "tested:v1" }, createToolSkillRecord("t"), {
              code: "function run(input) { return input; }",
              tests: [{ name: "echo", input: { value: run }, expected: { value: run } }]
            });
            expect(tested.ok).toBe(true);
            const proposed = summary(await handle.propose("tested:v1"));
            expect(proposed).toEqual({ ok: true, reason: null });
            expect(testedExecutions).toBe(1);
            return { refusedRegister, refusedPropose, reads, member: true, untested, proposed };
          });
        }
      }
      return digest.hex();
    },

    async capabilityPack() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(AT));
      const rand = mulberry32(0xb2_d7);
      const digest = new Digest();
      const root = await mkdtemp(path.join(tmpdir(), "p-poll-b2r-pack-"));
      dirs.push(root);
      await mkdir(path.join(root, "skills", "evidence"), { recursive: true });
      await writeFile(path.join(root, "skills", "evidence", "SKILL.md"), "---\nname: evidence\ndescription: Keep evidence.\n---\n\n# Evidence\n", "utf8");
      const pack = await readCapabilityPackFromDirectory({ root, source: "procedure-pack", sourceVersion: "git:abc123", repository: "https://github.com/example/pack" });
      for (let run = 0; run < 24; run += 1) {
        for (const shape of shapes) {
          const signing = shaped(shape, { issuer: "reviewer", issuedAt: AT, ...someOf(rand, { signingKey: ["k-secret", "other-secret"], keyId: ["k1"] }) });
          const attestation = createCapabilityPackProvenanceAttestation(pack, signing as never);
          const options = shaped(shape, someOf(rand, { signingKey: ["k-secret"], signingKeys: [{ k1: "k-secret" }], requireSignature: [true, false] }));
          await digest.addOutcome(() => {
            const verification = verifyCapabilityPackProvenanceAttestation(pack, attestation, options as never);
            return { ok: verification.ok, signed: verification.signatureVerified, issues: verification.issues.map((issue) => issue.code) };
          });
        }
      }
      return digest.hex();
    }
  };
}
const families: Record<string, () => Promise<string>> = {
  ...familiesFor(SHAPES),
  ...Object.fromEntries(Object.entries(familiesFor(PROXY_SHAPES)).map(([name, family]) => [`${name}Proxy`, family]))
};
const expected: Readonly<Record<string, string | undefined>> = {
  ...EXPECTED,
  ...Object.fromEntries(Object.keys(familiesFor(SHAPES)).map((name, index) => [`${name}Proxy`, EXPECTED_PROXY_IN_FAMILY_ORDER[index]]))
};

describe("P-POLL B2 verify repair H4: class, base, mixed and Proxy shapes read as before B2 on a clean prototype (@omega/core)", () => {
  for (const [name, family] of Object.entries(families)) {
    it(`${name}: ${expected[name] === "fw26-signature-contract" ? "each seeded outcome obeys required-signature admission" : "the seeded digest matches its accepted baseline"}`, async () => {
      assertObjectPrototypeClean();
      const digest = await family();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      // Skill families asserted every exact result above; the remaining families retain their goldens.
      if (expected[name] !== "fw26-signature-contract") expect(digest).toBe(expected[name]);
      assertObjectPrototypeClean();
    });
  }
});
