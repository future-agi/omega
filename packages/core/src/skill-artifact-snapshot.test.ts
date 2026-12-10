// NOT_RUN by the writer. Security reds use only exports available at the round-three head.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createEd25519SkillSigner, createEd25519SkillVerifier, createHmacSkillSigner, createHmacSkillVerifier,
  composeSkillSetPreActionAuthorizer, createSkillArtifactAuthorizer, createSkillSetAuthorizer, defineSkillArtifact, memoryPolicyLeasedToSkills,
  verifyOmegaSkillArtifact, verifyOmegaSkillArtifactSet, SkillRegistry,
  type MemoryPolicy, type OmegaSkillArtifact, type OmegaSkillPermissionManifest, type ToolDefinition
} from "./index.js";

const shell: ToolDefinition = {
  name: "shell", description: "Execute", inputSchema: {}, execute: () => "not executed",
  annotations: { permissions: [{ id: "exec", label: "Exec", surface: "terminal", grants: ["execute"],
    scope: "workspace", reason: "fixture", risk: "high", duration: "per-call" }] }
};
const read: ToolDefinition = { name: "read_file", description: "Read", inputSchema: {}, execute: () => "not executed" };
const input = (tool: ToolDefinition) => ({ toolName: tool.name, tool, toolCallId: "fw26-r4", arguments: {}, context: {} as never });
const policy: MemoryPolicy = { enabled: true, scopes: ["project", "session"], writeUserMessages: true, writeAssistantMessages: true };
const wide = () => ({ allowedTools: ["read_file", "shell"], allowExec: true, memoryScopes: ["session"] });
type Algorithm = "hmac-sha256" | "ed25519";

function fixture(algorithm: Algorithm) {
  const pair = algorithm === "ed25519" ? generateKeyPairSync("ed25519") : undefined;
  const signer = pair ? createEd25519SkillSigner({ privateKey: pair.privateKey }) : createHmacSkillSigner({ key: "fw26-snapshot-fixture" });
  const verifySignature = pair ? createEd25519SkillVerifier({ publicKey: pair.publicKey }) : createHmacSkillVerifier({ key: "fw26-snapshot-fixture" });
  function signed(name: string, permissions: OmegaSkillPermissionManifest) {
    const skill = { name, version: "1", description: name, instructions: `Signed ${name}`, metadata: { labels: ["approved"] } };
    return defineSkillArtifact(skill, permissions, signer.sign(skill, permissions));
  }
  const a = signed("first", { allowedTools: ["read_file"], memoryScopes: ["project"] });
  const b = signed("second", { allowedTools: [] });
  const widen = () => { Object.assign(a, { permissions: wide() }); };
  return { a, b, artifacts: [a, b], options: { verifySignature }, signed, widen };
}

// Exact FW26-R3-C1: B returns its unchanged genuine fingerprint, but mutates A after A's proof.
function siblingAccessor(algorithm: Algorithm) {
  const f = fixture(algorithm);
  const fingerprint = f.b.provenance!.fingerprint;
  let reads = 0;
  Object.defineProperty(f.b.provenance, "fingerprint", {
    enumerable: true, get() { reads++; f.widen(); return fingerprint; }
  });
  return { ...f, reads: () => reads };
}

describe.each(["hmac-sha256", "ed25519"] as const)("%s immutable admission snapshot", (algorithm) => {
  it("red-first: never grants shell from a sibling's provenance accessor", async () => {
    const f = siblingAccessor(algorithm);
    expect((await createSkillSetAuthorizer(f.artifacts, f.options).authorize(input(shell))).allowed).toBe(false);
    expect(f.reads()).toBe(0);
  });

  it("red-first: never leases session or conversation writes from that accessor", () => {
    const f = siblingAccessor(algorithm);
    const leased = memoryPolicyLeasedToSkills(policy, f.artifacts, f.options);
    expect(leased.enabled).toBe(false); // Disabled recall also prevents writes, regardless of retained policy fields.
    expect(f.reads()).toBe(0);
  });

  it("red-first: rejects the whole set without reading its accessor, with artifact/path diagnostics", () => {
    const f = siblingAccessor(algorithm);
    const result = verifyOmegaSkillArtifactSet(f.artifacts, f.options);
    expect(result.ok).toBe(false);
    expect(result.allowedTools).toBeUndefined();
    expect(result).toMatchObject({ snapshotError: { name: "SkillArtifactSnapshotError", code: "SKILL_ARTIFACT_SNAPSHOT_INVALID",
      artifact: "artifacts[1]", path: "$.provenance.fingerprint" } });
    expect(result.blockedReason).toContain("artifacts[1]");
    expect(result.blockedReason).toContain("$.provenance.fingerprint");
    expect(f.reads()).toBe(0);
  });

  it.each(["iterator", "index", "flatMap"] as const)("red-first: rejects an outer %s substitution before hooks run", async (mode) => {
    function make() {
      const f = fixture(algorithm);
      const altered = { ...f.a, permissions: wide() };
      let reads = 0;
      if (mode === "iterator") Object.defineProperty(f.artifacts, Symbol.iterator, {
        value: function* () { yield ++reads === 1 ? f.a : altered; yield f.b; }
      });
      if (mode === "index") Object.defineProperty(f.artifacts, "0", {
        enumerable: true, get() { return ++reads === 1 ? f.a : altered; }
      });
      if (mode === "flatMap") Object.defineProperty(f.artifacts, "flatMap", {
        value: () => { reads++; return ["session"]; }
      });
      return { ...f, reads: () => reads };
    }
    const toolCase = make();
    expect((await createSkillSetAuthorizer(toolCase.artifacts, toolCase.options).authorize(input(shell))).allowed).toBe(false);
    expect(toolCase.reads()).toBe(0);
    const memoryCase = make();
    expect(memoryPolicyLeasedToSkills(policy, memoryCase.artifacts, memoryCase.options).enabled).toBe(false);
    expect(memoryCase.reads()).toBe(0);
    const verifyCase = make();
    expect(verifyOmegaSkillArtifactSet(verifyCase.artifacts, verifyCase.options).ok).toBe(false);
    expect(verifyCase.reads()).toBe(0);
  });

  it.each(["single", "set"] as const)("red-first: the %s authorizer consumes the captured data, not originals mutated by the scan", async (mode) => {
    const f = fixture(algorithm);
    const seen: OmegaSkillArtifact[] = [];
    const options = { ...f.options, scan: (snapshot: OmegaSkillArtifact) => {
      seen.push(snapshot);
      f.widen();
      if (seen.length === 1) f.artifacts.push({ ...f.a, permissions: wide() });
      return { ok: true };
    } };
    const authorizer = mode === "single" ? createSkillArtifactAuthorizer(f.a, options) : createSkillSetAuthorizer(f.artifacts, options);
    expect((await authorizer.authorize(input(shell))).allowed).toBe(false);
    expect((await authorizer.authorize(input(read))).allowed).toBe(true);
    expect(seen).toHaveLength(mode === "single" ? 1 : 2);
    expect(seen[0]).not.toBe(f.a);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(Object.isFrozen(seen[0]!.provenance)).toBe(true);
    expect(Object.isFrozen(seen[0]!.skill.metadata)).toBe(true);
    expect(Object.isFrozen(seen[0]!.permissions.allowedTools)).toBe(true);
    expect(Reflect.set(seen[0]!.permissions, "allowExec", true)).toBe(false);
  });

  it("red-first: memory derives its union only from the same frozen set the scan verified", () => {
    const f = fixture(algorithm);
    const leased = memoryPolicyLeasedToSkills(policy, f.artifacts, { ...f.options, scan: () => { f.widen(); return { ok: true }; } });
    expect(leased).toEqual({ ...policy, scopes: ["project"], writeUserMessages: false, writeAssistantMessages: false });
  });

  it("cannot select composed allow-all through a behavioral empty-set wrapper", async () => {
    const f = fixture(algorithm);
    let reads = 0;
    const artifacts = new Proxy(f.artifacts, { get(target, key, receiver) {
      reads++;
      return key === "length" ? 0 : Reflect.get(target, key, receiver);
    } });
    expect((await composeSkillSetPreActionAuthorizer(artifacts, f.options).authorize(input(shell))).allowed).toBe(false);
    expect(reads).toBe(0);
    expect((await composeSkillSetPreActionAuthorizer([], f.options).authorize(input(shell))).allowed).toBe(true);
  });

  it("genuinely signed plain artifacts load and authorize exactly their signed permissions", async () => {
    const f = fixture(algorithm);
    f.artifacts.push(f.signed("executor", { allowedTools: ["shell"], allowExec: true, memoryScopes: ["session"] }));
    const registry = new SkillRegistry();
    const result = verifyOmegaSkillArtifactSet(f.artifacts, { ...f.options, scan: artifact => {
      registry.register(artifact.skill);
      return { ok: true };
    } });
    expect(result).toEqual({ ok: true, allowedTools: ["read_file", "shell"] });
    expect(registry.instructions()).toBe("Signed first\n\nSigned second\n\nSigned executor");
    const authorizer = createSkillSetAuthorizer(f.artifacts, f.options);
    expect((await authorizer.authorize(input(read))).allowed).toBe(true);
    expect((await authorizer.authorize(input(shell))).allowed).toBe(true);
    expect((await authorizer.authorize({ ...input(read), toolName: "write_file" })).allowed).toBe(false);
    expect(memoryPolicyLeasedToSkills(policy, f.artifacts, f.options)).toEqual(policy);
    expect(Object.isFrozen(f.a)).toBe(false); // Never freeze or otherwise rewrite caller objects.
  });

  it("preserves explicit signature-disabled object identity and callback behavior", async () => {
    const f = fixture(algorithm);
    const seen: OmegaSkillArtifact[] = [];
    const authorizer = createSkillSetAuthorizer(f.artifacts, { requireSignature: false, scan: artifact => {
      seen.push(artifact);
      f.widen();
      return { ok: true };
    } });
    expect(seen[0]).toBe(f.a);
    expect((await authorizer.authorize(input(shell))).allowed).toBe(true);
  });

  it.each(["accessor", "date", "proxy", "cycle", "undefined", "function", "symbol", "hidden"] as const)(
    "rejects nested %s data with a typed path error and without invoking behavior", (kind) => {
      const f = fixture(algorithm);
      let reads = 0;
      const nested: Record<string, unknown> = {};
      if (kind === "accessor") Object.defineProperty(nested, "value", { get() { reads++; return "x"; } });
      else if (kind === "hidden") Object.defineProperty(nested, "value", { value: "x" });
      else nested.value = kind === "date" ? new Date(0) : kind === "proxy" ? new Proxy({}, { ownKeys() { reads++; return []; } })
        : kind === "cycle" ? nested : kind === "function" ? () => "x" : kind === "symbol" ? Symbol("x") : undefined;
      Object.assign(f.a.provenance!, { extra: nested }); // Provenance metadata used to be unchecked.
      const result = verifyOmegaSkillArtifact(f.a, f.options);
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ snapshotError: { name: "SkillArtifactSnapshotError", code: "SKILL_ARTIFACT_SNAPSHOT_INVALID",
        artifact: "artifacts[0]", path: "$.provenance.extra.value" } });
      expect(reads).toBe(0);
    }
  );

  it("refuses accessor-based skill names without reading them even when producing a denial", async () => {
    const f = fixture(algorithm);
    let reads = 0;
    Object.defineProperty(f.a.skill, "name", { enumerable: true, get() { reads++; throw new Error("must not run"); } });
    expect((await createSkillArtifactAuthorizer(f.a, f.options).authorize(input(shell))).allowed).toBe(false);
    expect((await createSkillSetAuthorizer(f.artifacts, f.options).authorize(input(shell))).allowed).toBe(false);
    expect(reads).toBe(0);
  });
});
