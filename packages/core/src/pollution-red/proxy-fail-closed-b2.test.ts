/**
 * P-POLL B2 close-out (ruling 57 cost, ruling 137 (4)) and its verify repair: how the own-field reads treat a Proxy. The
 * ruling-57 LoCoMo recall workload measured +3.7% CPU (+4.3% wall) against c753cf487, over the 3% bound, so ownField and
 * holdsField take the fast path: a field neither the object nor its own class or base object holds is absent without a
 * second read through the object, so a Proxy's `get` trap never answers it. The close-out also read every field of a
 * Proxy as absent; its verify (H1) showed that this fails open wherever an absent field means "no restriction". The
 * repair reads a Proxy through its property descriptors: a transparent Proxy reads as its target, and a `get` trap's
 * answer is never taken.
 *
 * Allowing options: each gate that takes an options bag is called with a plain bag first (the control, pinned), then
 * with two Proxies whose `get` trap answers the allowing value: one over an empty target, one over a target that holds
 * the refusing value. At 706c56c75 (B2 verify repair), the first Proxy's trap was asked for the field ownField found
 * nowhere else, and the second's for the target's own field: both were read as allowing. Here the first reads as
 * absent and the second as its target's refusing value, and each gate refuses as with no option at all.
 *
 * Restricting fields (verify H1): the shared-block fence with blocks a connector hands out as transparent Proxies, a
 * durable step key with a transparent Proxy tenancy, and the work queue with a transparent Proxy submission. At
 * 731c11cef (the close-out head) a run that names no user got bob's private block, two tenants' step keys were the
 * untenanted key, and acme's submission was stored untenanted, so another caller's submission of the same key was
 * deduped onto acme's payload. Here each reads as the plain value. The process does not call hardenIntrinsics()
 * (P-POLL B2 spec R57-2).
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { createCapabilityPackProvenanceAttestation, readCapabilityPackFromDirectory, verifyCapabilityPackProvenanceAttestation } from "../capability-packs.js";
import { assembleContextPack } from "../contexts.js";
import { omegaDurableTaskStepIdempotencyKey } from "../durable-task.js";
import { createWorkQueue } from "../harness-os/process-queue/index.js";
import { createMcpToolServer } from "../mcp-server.js";
import { serveMcpHttp } from "../mcp-server-transports.js";
import { verifyOmegaSkillArtifact, type OmegaSkillArtifact } from "../skill-artifact.js";
import { defineTool } from "../tools.js";

const CONTROL = "control, a plain options bag";
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

/** The two Proxy shapes: an empty target, and a target that holds the refusing value; both traps answer `allowing`. */
function proxies<T extends object>(allowing: Record<string, unknown>, refusing: Record<string, unknown>): Record<string, T> {
  const trap = (target: object, key: PropertyKey, receiver: unknown) =>
    typeof key === "string" && Object.hasOwn(allowing, key) ? allowing[key] : Reflect.get(target, key, receiver);
  return {
    "a Proxy over an empty target": new Proxy({}, { get: trap }) as T,
    "a Proxy over a target holding the refusing value": new Proxy({ ...refusing }, { get: trap }) as T
  };
}

describe("ruling 57 fast path: a Proxy options bag is never read as allowing (core gates)", () => {
  it("skill artifact: requireSignature from a Proxy's trap never passes an unsigned artifact", () => {
    const unsigned = (): OmegaSkillArtifact => ({
      protocol: "omega-skill-artifact/v1",
      skill: { name: "notes", description: "Takes notes.", instructions: "Write notes." },
      permissions: { allowedTools: [] }
    }) as unknown as OmegaSkillArtifact;
    const clean = verifyOmegaSkillArtifact(unsigned(), {});
    expect(clean.ok, CONTROL).toBe(false);
    expect(verifyOmegaSkillArtifact(unsigned(), { requireSignature: true }).ok, CONTROL).toBe(false);
    const shapes = proxies<Record<string, unknown>>({ requireSignature: false }, { requireSignature: true });
    const got = Object.fromEntries(Object.entries(shapes).map(([shape, options]) => [shape, verifyOmegaSkillArtifact(unsigned(), options).ok]));
    expect(got).toEqual(Object.fromEntries(Object.keys(shapes).map((shape) => [shape, false])));
  });

  it("MCP HTTP server: allowedOrigins from a Proxy's trap never admits a foreign browser origin", async () => {
    const tool = defineTool({ name: "echo", description: "echo", inputSchema: { type: "object", properties: {} }, execute: async () => "ok" } as never);
    const outcome = async (options: object): Promise<unknown> => {
      const server = await serveMcpHttp(createMcpToolServer({ tools: [tool] }), options as never);
      try {
        const response = await fetch(server.url, {
          method: "POST",
          headers: { origin: "http://evil.example", "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
        });
        return { status: response.status, origin: response.headers.get("access-control-allow-origin") };
      } finally {
        await server.close();
      }
    };
    expect(await outcome({}), CONTROL).toEqual({ status: 403, origin: null });
    const shapes = proxies<object>({ allowedOrigins: ["http://evil.example"] }, { allowedOrigins: [] });
    const got: Record<string, unknown> = {};
    for (const [shape, options] of Object.entries(shapes)) got[shape] = await outcome(options);
    expect(got).toEqual(Object.fromEntries(Object.keys(shapes).map((shape) => [shape, { status: 403, origin: null }])));
  });

  it("capability pack: a signing key from a Proxy's trap never verifies an attestation signed with it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ppb2c-pack-"));
    dirs.push(root);
    await mkdir(path.join(root, "skills", "evidence"), { recursive: true });
    await writeFile(path.join(root, "skills", "evidence", "SKILL.md"), "---\nname: evidence\ndescription: Keep evidence.\n---\n\n# Evidence\n", "utf8");
    const pack = await readCapabilityPackFromDirectory({ root, source: "procedure-pack", sourceVersion: "git:abc123", repository: "https://github.com/example/pack" });
    const secret = ["fixture", "pack", "key"].join("-");
    const forged = createCapabilityPackProvenanceAttestation(pack, { issuer: "attacker", signingKey: secret, keyId: "k1" });
    const verify = (options: object) => {
      const verification = verifyCapabilityPackProvenanceAttestation(pack, forged, options as never);
      return { ok: verification.ok, signatureVerified: verification.signatureVerified };
    };
    expect(verify({}), CONTROL).toEqual({ ok: false, signatureVerified: false });
    const shapes = proxies<object>({ signingKey: secret, signingKeys: { k1: secret } }, { signingKeys: {} });
    const got = Object.fromEntries(Object.entries(shapes).map(([shape, options]) => [shape, verify(options)]));
    expect(got).toEqual(Object.fromEntries(Object.keys(shapes).map((shape) => [shape, { ok: false, signatureVerified: false }])));
  });
});

describe("verify repair H1: a transparent Proxy's restricting fields still restrict (core gates)", () => {
  const transparent = <T extends object>(value: T): T => new Proxy(value, {});

  it("shared-block fence: blocks a connector hands out as Proxies keep bob's private block from a run that names no user", async () => {
    const inner = new InMemoryMemoryStore();
    const owned = await inner.createBlock({ label: "bob notes", content: "BOB-PRIVATE-BLOCK", scope: "user", ownerId: "bob", agentIds: ["agent-a"] } as never);
    const shared = await inner.createBlock({ label: "team notes", content: "TEAM-SHARED-BLOCK", scope: "global", agentIds: ["agent-a"] } as never);
    // An ORM- or reactive-store-style connector: every block it lists is a transparent Proxy over the stored one.
    const connector = (proxied: boolean) => new Proxy(inner, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key === "listBlocks") {
          return async (...args: unknown[]) => {
            const blocks = await (value as (...a: unknown[]) => Promise<object[]>).apply(target, args);
            return proxied ? blocks.map((block) => transparent({ ...block })) : blocks;
          };
        }
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
    const pack = async (proxied: boolean, userId?: string): Promise<string> => {
      const result = JSON.stringify(await assembleContextPack({
        memory: connector(proxied) as never,
        agent: { id: "agent-a", name: "a", instructions: "x", memory: { enabled: true, scopes: ["user", "global"], sharedBlockIds: [owned.id, shared.id] } } as never,
        input: { input: "hello", ...(userId === undefined ? {} : { userId }) } as never,
        context: { sessionId: "s1", runId: "r1", traceId: "t1" } as never
      }));
      return result.includes("BOB-PRIVATE-BLOCK") ? "bob's block" : result.includes("TEAM-SHARED-BLOCK") ? "team block only" : "none";
    };
    const plain = { noUser: await pack(false), ada: await pack(false, "ada"), bob: await pack(false, "bob") };
    expect(plain, CONTROL).toEqual({ noUser: "team block only", ada: "team block only", bob: "bob's block" });
    expect({ noUser: await pack(true), ada: await pack(true, "ada"), bob: await pack(true, "bob") }).toEqual(plain);
  });

  it("durable step key: a Proxy tenancy keys its own tenant's step, never the untenanted key", () => {
    const key = (tenancy?: object) => omegaDurableTaskStepIdempotencyKey({ taskId: "t", epochId: "e", stepId: "s", ...(tenancy ? { tenancy: tenancy as never } : {}) });
    const plain = { acme: key({ scope: "org", orgId: "acme" }), globex: key({ scope: "org", orgId: "globex" }), none: key() };
    expect(new Set(Object.values(plain)).size, CONTROL).toBe(3);
    expect({ acme: key(transparent({ scope: "org", orgId: "acme" })), globex: key(transparent({ scope: "org", orgId: "globex" })), none: key() }).toEqual(plain);
  });

  it("work queue: acme's Proxy submission stays acme's, and an untenanted submission of the same key is its own", () => {
    const run = (proxied: boolean) => {
      const queue = createWorkQueue();
      const acme = { idempotencyKey: "invoice-7", kind: "job", payload: { secret: ["ACME", "PAYLOAD"].join("-") }, tenantId: "acme" };
      const first = queue.enqueue((proxied ? transparent(acme) : acme) as never);
      const second = queue.enqueue({ idempotencyKey: "invoice-7", kind: "job", payload: { secret: "mine" } } as never);
      const tenant = (item: object) => (Object.hasOwn(item, "tenantId") ? (item as { tenantId?: string }).tenantId : null);
      return { first: { deduped: first.deduped, tenant: tenant(first.item) }, second: { deduped: second.deduped, tenant: tenant(second.item), payload: second.item.payload } };
    };
    const plain = run(false);
    expect(plain, CONTROL).toEqual({ first: { deduped: false, tenant: "acme" }, second: { deduped: false, tenant: null, payload: { secret: "mine" } } });
    expect(run(true)).toEqual(plain);
  });
});
