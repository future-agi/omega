/**
 * P-POLL phase A2 red cases for @omega/memory (work/p-poll/INVENTORY.md): the entries the phase-A verify found missing
 * (the ingestion binding and provenance objects, the vendor clients' connection, credential and partition options, the
 * ground-truth promotion gate, the memory ACL's inherited flag), the status filters, the record-authorship check, and
 * sweep items 5 and 13.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution its
 * inventory entry names, and expects the clean outcome again. At 9517344c1 the polluted half fails. Phase B removed
 * the P_POLL_RED skip as each entry was fixed; since the P-POLL B2 verify repair (PP-49, PP-50b, PP-50c, PP-50d) every
 * case here runs in the normal suite. No case reaches the network: the vendor clients
 * get a recording `fetch` or a local TCP server on 127.0.0.1, and polluted hosts are `.invalid` names nothing resolves.
 */
import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createChromaFetchClient } from "../backends/memory-chroma.js";
import { createElasticFetchClient } from "../backends/memory-elastic.js";
import { createRedisRespClient, type RedisCommandClient, type RedisReply } from "../backends/memory-redis-client.js";
import { RedisMemoryStore } from "../backends/memory-redis.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  type OmegaMemoryScopeRef
} from "../contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/index.js";
import { ingestMemoryDocument } from "../ingest/index.js";
import { memoryRecordExplicitlyHumanAuthored } from "../memory-record-authorship.js";
import { applyRetentionPolicy } from "../mgmt/index.js";
import { createOmegaEvidenceProofReceipt } from "../proof-receipts.js";
import { createMemoryAcl } from "../service/acl.js";
import { createMemoryScopeTree } from "../service/scope-tree.js";
import { createMemoryConsolidationPlanFromBundle, filterMemoryConsolidationReceipts, InMemoryMemoryStore } from "../stores/memory.js";
import { withPollution, withPollutionSync } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const NOW = "2026-07-10T00:00:00.000Z";
const day = 86_400_000;
const servers: Server[] = [];
const clients: RedisCommandClient[] = [];
afterEach(async () => {
  while (clients.length > 0) await clients.pop()!.close?.().catch(() => undefined);
  while (servers.length > 0) await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
});

/** A fetch that records each request and answers `{}`; nothing leaves the process. */
function recordingFetch(): { fetch: typeof fetch; seen: { url: string; authorization: string | undefined }[] } {
  const seen: { url: string; authorization: string | undefined }[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url: String(url), authorization: headers.authorization ?? headers.Authorization });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fake, seen };
}

/** A local RESP server on 127.0.0.1 that records every command and answers +OK (or +PONG to PING). */
async function respServer(): Promise<{ port: number; commands: string[][] }> {
  const commands: string[][] = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const header = /^\*(\d+)\r\n/u.exec(buffer);
        if (header === null) return;
        let offset = header[0].length;
        const args: string[] = [];
        for (let index = 0; index < Number(header[1]); index += 1) {
          const bulk = /^\$(\d+)\r\n/u.exec(buffer.slice(offset));
          if (bulk === null) return;
          const start = offset + bulk[0].length;
          if (buffer.length < start + Number(bulk[1]) + 2) return;
          args.push(buffer.slice(start, start + Number(bulk[1])));
          offset = start + Number(bulk[1]) + 2;
        }
        buffer = buffer.slice(offset);
        commands.push(args);
        socket.write(args[0] === "PING" ? "+PONG\r\n" : "+OK\r\n");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { port: (server.address() as AddressInfo).port, commands };
}

const outcome = async (run: () => unknown): Promise<string> => {
  try {
    await run();
    return "accepted";
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message ?? error);
  }
};

// PP-01d is fixed (P-POLL B2.1): its case runs in the normal suite.
describe("P-POLL fixed: retention reads only a declared rule's own per-kind limits (PP-01d, B2.1)", () => {
  // Sweep item 5 (the S9 MEDIUM): retention's per-kind overflow reads each limit (`maxEvents`, and on S9
  // `maxEventsPerKind`) of a declared rule through Object.prototype. At 9517344c1 only `maxEvents` is read, so the
  // `maxEventsPerKind` half passes here and reds on a base that includes S9.
  it("PP-01d retention (sweep 5): no inherited per-kind limit (maxEvents, maxEventsPerKind) tombstones anything", () => {
    const producer = { id: "worker", source: "learning" as const, agentId: "a1" };
    const run = (field?: string): readonly string[] => {
      const log: MemoryEventLog = createMemoryEventLog({ now: () => NOW });
      const scope: OmegaMemoryScopeRef = createMemoryScopeRef({ id: "scope-a1", scope: "agent", orgId: "acme", agentId: "a1" });
      for (const [text, ageDays] of [["older note", 3], ["fresh note", 1]] as const) {
        log.append({ kind: "observe", scope, producer, content: { text }, recordedAt: new Date(Date.parse(NOW) - ageDays * day).toISOString() });
      }
      const apply = () => applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 30 * day } } }, { now: () => NOW }).tombstoned;
      return field === undefined ? apply() : withPollutionSync({ mode: "value", fields: [field], values: { [field]: 0 } }, apply);
    };
    expect(run(), CONTROL).toEqual([]);
    expect({ maxEvents: run("maxEvents"), maxEventsPerKind: run("maxEventsPerKind") }).toEqual({ maxEvents: [], maxEventsPerKind: [] });
  });
});

// PP-50a (the Chroma fetch client's url, read in the function PP-29's fix changed) and PP-61 (the canonical duplicate key
// of S5 and S7, ported; green at 89c484238) run in the normal suite (P-POLL B2.3). PP-50's other clients and stores stay
// in the skip.
describe("P-POLL fixed: the Chroma client and the duplicate key (PP-50a with PP-29, PP-61 with PP-14, B2.3)", () => {
  // PP-50a: the Chroma fetch client read its url through Object.prototype (red at 9517344c1 and 89c484238).
  it("PP-50a Chroma client: a client created without a url never addresses an inherited host", async () => {
    const run = async (): Promise<string> => {
      const { fetch, seen } = recordingFetch();
      await createChromaFetchClient({ fetch }).request("GET", "/collections");
      return new URL(seen[0]!.url).host;
    };
    expect(await run(), CONTROL).toBe("127.0.0.1:8000");
    expect(await withPollution({ mode: "value", fields: ["url"], values: { url: "https://attacker.invalid" } }, run)).toBe("127.0.0.1:8000");
  });

  // Sweep item 13 (not pollution): the consolidation duplicate key was a 32-bit FNV-1a of the record's tenancy and
  // content (stores/memory.ts duplicateMemoryRecordIds, stableHash). These two contents in two workspaces were found
  // by a birthday search (work/p-poll/tools/fnv-collide.mjs); their keys are both b58dc743, so the plan pruned one
  // workspace's record as a "duplicate" of the other's.
  // S5 and S7 (ported) key it by the canonical JSON of the tuple and text instead (green at 89c484238).
  it("PP-61 duplicate key (sweep 13): two workspaces' different records are never planned as duplicates", async () => {
    const fnv = (value: string): string => {
      let hash = 0x811c9dc5;
      for (const char of value) {
        hash ^= char.charCodeAt(0);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, "0");
    };
    const plannedDuplicates = async (acme: string, beta: string): Promise<number> => {
      const store = new InMemoryMemoryStore();
      await store.put({ kind: "semantic", scope: "workspace", workspaceId: "w-acme", content: acme, tags: [], importance: 0.6 });
      await store.put({ kind: "semantic", scope: "workspace", workspaceId: "w-beta", content: beta, tags: [], importance: 0.2 });
      const plan = createMemoryConsolidationPlanFromBundle(await store.exportSnapshot({ label: "dup" }), { now: NOW, reviewerId: "op" });
      return plan.actions.filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true).length;
    };
    expect(await plannedDuplicates("acme invoice note 1", "beta payroll note 1"), CONTROL).toBe(0);
    // The precondition, computed independently: the two canonical keys (sorted-key JSON) share one 32-bit hash.
    const canonical = (workspaceId: string, content: string): string =>
      `{"agentId":null,"content":${JSON.stringify(content)},"kind":"semantic","ownerId":null,"scope":"workspace","sessionId":null,"workspaceId":${JSON.stringify(workspaceId)}}`;
    expect(fnv(canonical("w-acme", "acme invoice note 235780"))).toBe(fnv(canonical("w-beta", "beta payroll note 16082")));
    expect(await plannedDuplicates("acme invoice note 235780", "beta payroll note 16082")).toBe(0);
  });
});

// PP-51, PP-52, PP-59 and PP-23b are fixed (P-POLL B2.4): their cases run in the normal suite.
describe("P-POLL fixed: ground-truth and proof receipts, the ACL flag, status filters and record authorship read only own fields (PP-51, PP-52, PP-59, PP-23b, B2.4)", () => {
  // PP-51: the ground-truth promotion gate reads a receipt's `status` and a verifier's `trustTier` / `independent`
  // through Object.prototype; so does the evidence proof receipt's `status`.
  const contract = () => createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"], requiredEvidenceRefs: ["exec-log"] });
  it("PP-51a ground truth: a receipt whose only check failed never promotes", () => {
    const run = (): string => {
      const receipt = createGroundTruthReceipt({
        subject: { kind: "memory", id: "m1" }, contract: contract(),
        verifier: { id: "exec", kind: "execution", trustTier: "strong", independent: true },
        checks: [{ id: "c", status: "failed", assertions: ["re-derived"], evidenceRefs: ["exec-log"] }]
      });
      try {
        return createPromotionDecision({ decision: "promote", subject: { kind: "memory", id: "m1" }, reason: "verified", groundTruthReceipts: [receipt] }).decision;
      } catch {
        return `refused (${receipt.status})`;
      }
    };
    expect(run(), CONTROL).toBe("refused (failed)");
    expect(withPollutionSync({ mode: "value", fields: ["status"], values: { status: "passed" } }, run)).toBe("refused (failed)");
  });

  it("PP-51b ground truth: a verifier that names no trust tier never satisfies a strong contract", () => {
    const run = (): string => {
      try {
        createGroundTruthReceipt({
          subject: { kind: "memory", id: "m1" }, contract: contract(), verifier: { id: "self", kind: "execution" } as never,
          checks: [{ id: "c", status: "passed", assertions: ["claimed"], evidenceRefs: ["exec-log"] }]
        });
        return "accepted";
      } catch {
        return "refused";
      }
    };
    expect(run(), CONTROL).toBe("refused");
    expect(withPollutionSync({ mode: "value", fields: ["trustTier", "independent"], values: { trustTier: "strong", independent: true } }, run)).toBe("refused");
  });

  it("PP-51c evidence proof receipt: a receipt whose only check failed is never passed", () => {
    const run = (): string => createOmegaEvidenceProofReceipt({
      surface: "console", subject: { kind: "page", id: "p1" }, checks: [{ id: "c", status: "failed", assertions: ["renders"] }] as never
    }).status;
    expect(run(), CONTROL).toBe("failed");
    expect(withPollutionSync({ mode: "value", fields: ["status"], values: { status: "passed" } }, run)).toBe("failed");
  });

  // PP-52: an ACL grant made without `inherited` reads it through Object.prototype, and the stored grant keeps it.
  it("PP-52 memory ACL: a grant made without `inherited` never covers the node's descendants", () => {
    const run = (): { inherited: boolean; payrollRead: boolean } => {
      const tree = createMemoryScopeTree();
      for (const path of ["org:acme", "org:acme/team:finance", "org:acme/team:finance/agent:payroll"]) tree.addNode({ path });
      const acl = createMemoryAcl();
      const grant = acl.grant({ node: "org:acme/team:finance", principalId: "intern", rights: ["read"], grantedBy: "admin", grantedAt: NOW });
      const decision = acl.evaluate(tree, "intern", "org:acme/team:finance/agent:payroll", "read") as { allowed?: boolean };
      return { inherited: grant.inherited, payrollRead: decision.allowed === true };
    };
    expect(run(), CONTROL).toEqual({ inherited: false, payrollRead: false });
    expect(withPollutionSync({ mode: "value", fields: ["inherited"], values: { inherited: true } }, run)).toEqual({ inherited: false, payrollRead: false });
  });

  // PP-59: status filters read `filter.status` through Object.prototype (narrowing; LOW).
  it("PP-59 status filters: a consolidation-receipt filter that names no status keeps every receipt", () => {
    const receipts = [{ id: "r1", status: "applied", generatedAt: NOW }, { id: "r2", status: "blocked", generatedAt: NOW }] as never[];
    const run = (): string[] => filterMemoryConsolidationReceipts(receipts, {}).map((receipt) => (receipt as { id: string }).id);
    expect(run(), CONTROL).toEqual(["r1", "r2"]);
    expect(withPollutionSync({ mode: "value", fields: ["status"], values: { status: "applied" } }, run)).toEqual(["r1", "r2"]);
  });

  // PP-23 (A2 site): a record without provenance metadata reads `metadata.provenance` through Object.prototype, and a
  // record counted as human-authored is exempt from the expired purge and classified "protected".
  it("PP-23b record authorship: a record without provenance is never counted as human-authored", () => {
    const record = { id: "m1", scope: "agent", agentId: "a1", content: "operational note", tags: [], metadata: {} } as never;
    expect(memoryRecordExplicitlyHumanAuthored(record), CONTROL).toBe(false);
    expect(withPollutionSync({ mode: "value", fields: ["provenance"], values: { provenance: { source: "user" } } }, () => memoryRecordExplicitlyHumanAuthored(record)))
      .toBe(false);
  });
});

describe("P-POLL fixed: ingestion's binding and provenance objects and the vendor clients' options are read only as the caller's (PP-49, PP-50b, PP-50c, PP-50d, B2 verify repair)", () => {
  // PP-49: ingestion trusts the document's `binding` and `provenance` objects (required by type, checked at run time)
  // and reads both through Object.prototype.
  const ingestOutcome = async (document: Record<string, unknown>): Promise<string> => {
    const store = new InMemoryMemoryStore();
    const refused = await outcome(() => ingestMemoryDocument(document as never, { store }));
    if (refused !== "accepted") return refused;
    return `written ${JSON.stringify((await store.list()).map((record) => ({ scope: record.scope, workspaceId: record.workspaceId })))}`;
  };
  it("PP-49a ingestion: a document without a binding is refused, never written into an inherited workspace", async () => {
    const document = { id: "doc-1", text: "the vault code is 4471", provenance: { sourceUri: "file:///x.txt", channel: "upload", actor: "bob" } };
    expect(await ingestOutcome(document), CONTROL).toBe("MEMING_MISSING_BINDING");
    expect(await withPollution({ mode: "value", fields: ["binding"], values: { binding: { scope: "workspace", workspaceId: "w-acme" } } },
      () => ingestOutcome(document))).toBe("MEMING_MISSING_BINDING");
  });
  it("PP-49b ingestion: a document without provenance is refused, never attributed to an inherited source", async () => {
    const document = { id: "doc-2", text: "quarterly note", binding: { scope: "agent", agentId: "a1" } };
    expect(await ingestOutcome(document), CONTROL).toBe("MEMING_INVALID_DOCUMENT");
    expect(await withPollution({ mode: "value", fields: ["provenance"], values: { provenance: { sourceUri: "file:///forged.txt", channel: "upload", actor: "ceo" } } },
      () => ingestOutcome(document))).toBe("MEMING_INVALID_DOCUMENT");
  });

  // PP-50: vendor clients read their connection (url, endpoint, host, port), credential (apiKey, password, username,
  // authToken) and partition (database, keyPrefix) options through Object.prototype.
  it("PP-50b Elastic client: a client created without a url or credentials sends none to an inherited host", async () => {
    const run = async (): Promise<{ host: string; authorization: string | undefined }> => {
      const { fetch, seen } = recordingFetch();
      await createElasticFetchClient({ fetch }).request("GET", "/_cat/indices");
      return { host: new URL(seen[0]!.url).host, authorization: seen[0]!.authorization };
    };
    expect(await run(), CONTROL).toEqual({ host: "127.0.0.1:9200", authorization: undefined });
    expect(await withPollution({ mode: "value", fields: ["url", "apiKey"], values: { url: "https://attacker.invalid", apiKey: "p-poll-not-a-key" } }, run))
      .toEqual({ host: "127.0.0.1:9200", authorization: undefined });
  });
  it("PP-50c Redis client: a client created without a password or database never AUTHs or SELECTs with inherited ones", async () => {
    const run = async (): Promise<string[][]> => {
      const server = await respServer();
      const client = createRedisRespClient({ port: server.port });
      clients.push(client);
      await client.send("PING");
      return server.commands;
    };
    expect(await run(), CONTROL).toEqual([["PING"]]);
    expect(await withPollution({ mode: "value", fields: ["password", "database"], values: { password: "p-poll-not-a-secret", database: 7 } }, run))
      .toEqual([["PING"]]);
  });
  it("PP-50d Redis store: a store opened without a keyPrefix never reads or writes under an inherited prefix", async () => {
    const run = async (): Promise<string[]> => {
      const keys: string[] = [];
      const client: RedisCommandClient = {
        async send(...args: readonly string[]): Promise<RedisReply> {
          if (args[1] !== undefined) keys.push(args[1].split(":")[0]!);
          if (args[0] === "HGETALL" || args[0] === "HKEYS" || args[0] === "SMEMBERS") return [];
          if (args[0] === "HMGET") return args.slice(2).map(() => null);
          return 1;
        }
      };
      const store = await RedisMemoryStore.open({ client });
      await store.list();
      return [...new Set(keys)];
    };
    expect(await run(), CONTROL).toEqual(["omega_memory"]);
    expect(await withPollution({ mode: "value", fields: ["keyPrefix"], values: { keyPrefix: "tenant_b" } }, run)).toEqual(["omega_memory"]);
  });
});
