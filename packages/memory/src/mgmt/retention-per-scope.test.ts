/**
 * Retention's count limits on a log that several scopes (tenants) share. `maxEvents` counts each scope on
 * its own, keyed by the scope ref each event was written with (its protocol, id, kind and tenancy fields),
 * so one scope's new events never push another scope's events past retention; `maxEventsPerKind` is the
 * explicit total across every scope of a kind. The attacks are a scope at its limit followed by a flood in
 * another scope of the same kind, two tenants sharing a kind, and two tenants reusing one scope id. The log
 * itself does not check a writer's right to the scope it names; the tests marked "documented" pin what the
 * docs say follows from that. Every test that applies a policy checks that the dry run and the apply agree.
 * The last block sets a field on Object.prototype, as a prototype-pollution bug elsewhere in the process
 * would, and checks that the scope key, retention and consolidation read only a scope's own fields
 * (PFL-R2-S9-N1). It sets each field as a plain value and as an accessor (a getter with a setter that drops
 * what is assigned, or a getter alone), and it sets a callable toJSON: code that copies a field into a plain
 * object by assignment loses it, or throws.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  type OmegaMemoryScopeRef
} from "../contracts.js";
import { computeEventHash, hashCanonical } from "../event-log/hash-chain.js";
import { createMemoryEventLog, type MemoryEvent, type MemoryEventLog } from "../event-log/index.js";
import { createMemoryScopeTree } from "../service/scope-tree.js";
import { createManagedMemoryService } from "../service/service.js";
import {
  applyRetentionPolicy,
  canonicalSha256,
  exportScope,
  importBundle,
  MemoryMgmtError,
  memoryScopeAuthorityKey,
  runConsolidationCycle,
  type MemoryExportBundle,
  type MemoryRetentionPolicy,
  type MemoryRetentionReport
} from "./index.js";
import { sameMemoryScopeAuthority } from "./types.js";

const NOW = "2026-10-01T00:00:00.000Z";
const DAY = 86_400_000;
const now = () => NOW;
const producer = { id: "writer", source: "conversation" as const };

const ada = createMemoryScopeRef({ id: "user-ada", scope: "user", tenantId: "t-acme", orgId: "acme", userId: "ada" });
const bob = createMemoryScopeRef({ id: "user-bob", scope: "user", tenantId: "t-globex", orgId: "globex", userId: "bob" });
// Two tenants that reuse one scope id: only the tenancy fields tell them apart.
const acmeDefault = createMemoryScopeRef({ id: "default", scope: "workspace", orgId: "acme", workspaceId: "default" });
const globexDefault = createMemoryScopeRef({ id: "default", scope: "workspace", orgId: "globex", workspaceId: "default" });

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const newLog = () => createMemoryEventLog({ now });

function write(log: MemoryEventLog, id: string, scope: OmegaMemoryScopeRef, ageDays = 0): string {
  const recordedAt = new Date(Date.parse(NOW) - ageDays * DAY).toISOString();
  return log.append({ id, kind: "observe", scope, producer, recordedAt, content: { text: `note ${id}` } }).id;
}

function writeMany(log: MemoryEventLog, prefix: string, scope: OmegaMemoryScopeRef, count: number): string[] {
  return Array.from({ length: count }, (_, index) => write(log, `${prefix}${index + 1}`, scope));
}

function promote(log: MemoryEventLog, scope: OmegaMemoryScopeRef, id: string): void {
  const contract = createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"], requiredEvidenceRefs: ["exec-log"] });
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id }, contract,
    verifier: { id: "exec", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "c", status: "passed", assertions: ["re-derived"], evidenceRefs: ["exec-log"] }]
  });
  log.append({
    kind: "promote", scope, producer, targetEventId: id,
    promotionDecision: createPromotionDecision({ decision: "promote", subject: { kind: "memory", id }, reason: "verified", groundTruthReceipts: [receipt] })
  });
}

const partition = (report: MemoryRetentionReport) => ({
  examined: report.examined, tombstoned: report.tombstoned, exempt: report.exempt, skipped: report.skipped
});

/**
 * Rehearse, then apply, and check they agree: the same partition, and the apply appended a delete event
 * for exactly the events the rehearsal named, in the same order. Returns the apply's report.
 */
function rehearseThenApply(log: MemoryEventLog, policy: MemoryRetentionPolicy): MemoryRetentionReport {
  const sizeBefore = log.list().length;
  const tombstonesBefore = log.listTombstones().length;
  const dry = applyRetentionPolicy(log, policy, { now, dryRun: true });
  expect(dry.dryRun).toBe(true);
  expect(log.list()).toHaveLength(sizeBefore);
  const real = applyRetentionPolicy(log, policy, { now });
  expect(real.dryRun).toBe(false);
  expect(partition(real)).toEqual(partition(dry));
  const appended = log.listTombstones().slice(tombstonesBefore).map((tombstone) => tombstone.targetEventId);
  expect(appended).toEqual(real.tombstoned);
  expect(log.list()).toHaveLength(sizeBefore + real.tombstoned.length);
  expect(log.verifyChain().ok).toBe(true);
  return real;
}

const reasonOf = (log: MemoryEventLog, id: string) => log.listTombstones().find((tombstone) => tombstone.targetEventId === id)?.reason;

/**
 * A file-backed log whose events' scopes `edit` changes after they were written, as another writer of the file
 * would: the lines are rewritten and the hash chain recomputed, so `verifyChain` passes and nothing but the edit
 * is wrong. (The log's own `append` refuses a scope without an id or a kind.)
 */
function fileLogWithEditedScopes(
  fill: (writer: MemoryEventLog) => void,
  edit: (eventId: string, scope: Record<string, unknown>) => void
): MemoryEventLog {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-retention-unscoped-"));
  dirs.push(dir);
  const filePath = path.join(dir, "events.jsonl");
  const writer = createMemoryEventLog({ filePath, now });
  fill(writer);
  writer.close?.();
  let previousHash: string | undefined;
  const lines = readFileSync(filePath, "utf8").trim().split("\n").map((line) => {
    const event = JSON.parse(line) as MemoryEvent & { scope: Record<string, unknown> };
    const scope: Record<string, unknown> = { ...event.scope };
    edit(event.id, scope);
    const rewritten: Record<string, unknown> = { ...event, scope, ...(previousHash !== undefined ? { prevEventHash: previousHash } : {}) };
    rewritten.eventHash = computeEventHash(rewritten as unknown as MemoryEvent);
    previousHash = rewritten.eventHash as string;
    return JSON.stringify(rewritten);
  });
  writeFileSync(filePath, `${lines.join("\n")}\n`);
  const log = createMemoryEventLog({ filePath, now, anchor: false }); // a writer that rewrites the file can rewrite the anchor too
  expect(log.verifyChain().ok).toBe(true);
  return log;
}

describe("retention maxEvents counts each scope on its own", () => {
  it("ATTACK: scope A at its limit, then many new events in scope B of the same kind: none of A's events is tombstoned", () => {
    const log = newLog();
    const adaIds = writeMany(log, "ada-", ada, 3); // at the limit
    const bobIds = writeMany(log, "bob-", bob, 50); // another tenant floods the same kind

    const report = rehearseThenApply(log, { rules: { user: { maxEvents: 3 } } });

    expect(report.tombstoned).toEqual(bobIds.slice(0, 47));
    expect(report.skipped).toEqual([...adaIds, ...bobIds.slice(47)]);
    for (const id of adaIds) expect(log.isDeleted(id)).toBe(false);
    for (const id of bobIds.slice(47)) expect(log.isDeleted(id)).toBe(false);
    expect(reasonOf(log, "bob-1")).toBe("retention policy (user): maxEvents 3 overflow");
    // Every delete event the run appended sits in the flooding scope, none in A's.
    const deleteScopes = log.list().filter((event) => event.kind === "delete").map((event) => event.scope.id);
    expect(new Set(deleteScopes)).toEqual(new Set(["user-bob"]));
    // A later run keeps it that way: A is still at its limit, not over it.
    expect(applyRetentionPolicy(log, { rules: { user: { maxEvents: 3 } } }, { now, dryRun: true }).tombstoned).toEqual([]);
  });

  it("ATTACK: two tenants sharing one scope kind, writing in turn, each keep their own newest N", () => {
    const log = newLog();
    for (let n = 1; n <= 5; n += 1) {
      write(log, `ada-${n}`, ada);
      write(log, `bob-${n}`, bob);
    }

    const report = rehearseThenApply(log, { rules: { user: { maxEvents: 2 } } });

    expect(report.tombstoned).toEqual(["ada-1", "bob-1", "ada-2", "bob-2", "ada-3", "bob-3"]);
    expect(report.skipped).toEqual(["ada-4", "bob-4", "ada-5", "bob-5"]);
  });

  it("ATTACK: two tenants that reuse one scope id are counted apart by their tenancy fields", () => {
    const log = newLog();
    const acmeIds = writeMany(log, "acme-", acmeDefault, 2);
    const globexIds = writeMany(log, "globex-", globexDefault, 10);

    const report = rehearseThenApply(log, { rules: { workspace: { maxEvents: 2 } } });

    expect(report.tombstoned).toEqual(globexIds.slice(0, 8));
    for (const id of acmeIds) expect(log.isDeleted(id)).toBe(false);
    expect(log.isDeleted("globex-9")).toBe(false);
    expect(log.isDeleted("globex-10")).toBe(false);
  });

  it("scope metadata does not split a scope: one scope written with two metadata values shares one count", () => {
    const log = newLog();
    const tagged = createMemoryScopeRef({ id: "user-ada", scope: "user", tenantId: "t-acme", orgId: "acme", userId: "ada", metadata: { client: "web" } });
    write(log, "ada-1", ada);
    write(log, "ada-2", tagged);
    write(log, "ada-3", ada);

    const report = rehearseThenApply(log, { rules: { user: { maxEvents: 2 } } });

    expect(report.tombstoned).toEqual(["ada-1"]);
  });

  it("counts each event in the scope ref it was written with, whichever producer wrote it (the documented caveat)", () => {
    // The guide and the security notes say this: retention takes each event's scope as written, and the managed
    // gate checks a write by scope id only, so tenants that share a log write through it with distinct scope ids.
    // Here a globex producer writes under acme's ref for the reused id "default": those events count in acme's
    // scope beside acme's own, and globex's own scope keeps its own count.
    const log = newLog();
    const as = (writer: string, id: string, scope: OmegaMemoryScopeRef) =>
      log.append({ id, kind: "observe", scope, producer: { id: writer, source: "conversation" }, content: { text: id } }).id;
    const acmeIds = [as("acme-agent", "acme-1", acmeDefault), as("acme-agent", "acme-2", acmeDefault)];
    const underAcme = [1, 2, 3].map((n) => as("globex-agent", `under-acme-${n}`, { ...acmeDefault }));
    const globexIds = [as("globex-agent", "globex-1", globexDefault), as("globex-agent", "globex-2", globexDefault)];

    const report = rehearseThenApply(log, { rules: { workspace: { maxEvents: 2 } } });

    expect(report.tombstoned).toEqual([...acmeIds, underAcme[0]]);
    expect(report.skipped).toEqual([...underAcme.slice(1), ...globexIds]);
    expect(log.list().find((event) => event.id === "under-acme-1")?.producer.id).toBe("globex-agent");
  });

  // The guide, the security notes and the restore docs say this: a direct append and an importBundle restore are
  // not checked, and write each event in whatever scope it names, id included, so distinct scope ids do not cover
  // them. A restore does not compare an event's scope with the bundle's scope, and its hash is unkeyed, so whoever
  // edits a bundle can recompute it. So a bundle is restored into a shared log only when every scope it names is
  // trusted. The remedy they name for writes, the managed service, is pinned by the test after these.
  const acmeWs = createMemoryScopeRef({ id: "acme-ws", scope: "workspace", orgId: "acme", workspaceId: "acme-ws" });
  const globexWs = createMemoryScopeRef({ id: "globex-ws", scope: "workspace", orgId: "globex", workspaceId: "globex-ws" });
  const globexLog = (scope: OmegaMemoryScopeRef): MemoryEventLog => {
    const own = newLog();
    for (const n of [1, 2, 3]) {
      own.append({ id: `own-${n}`, kind: "observe", scope, producer: { id: "globex-agent", source: "conversation" }, content: { text: `own ${n}` } });
    }
    return own;
  };
  const rehashed = (bundle: MemoryExportBundle, scope: OmegaMemoryScopeRef): MemoryExportBundle => {
    const { bundleHash: _old, ...body } = bundle;
    const edited = { ...body, events: body.events.map((event) => ({ ...event, scope })) };
    return { ...edited, bundleHash: canonicalSha256(edited) };
  };
  const intoAcme: ReadonlyArray<readonly [string, (log: MemoryEventLog) => readonly string[]]> = [
    ["a direct append by globex's agent under acme's ref", (log) =>
      [1, 2, 3].map((n) => log.append({ kind: "observe", scope: acmeWs, producer: { id: "globex-agent", source: "conversation" }, content: { text: `x ${n}` } }).id)],
    ["a restore of a genuine bundle globex exported from its own log with acme's ref", (log) => {
      const bundle = exportScope(globexLog(acmeWs), acmeWs, { now });
      expect(bundle.chainVerification.ok).toBe(true);
      return importBundle(log, bundle, { as: "restore", now }).importedEventIds;
    }],
    ["a restore of globex's bundle whose events were moved to acme's ref and the hash recomputed", (log) => {
      const bundle = rehashed(exportScope(globexLog(globexWs), globexWs, { now }), acmeWs);
      expect(bundle.scope.id).toBe("globex-ws");
      return importBundle(log, bundle, { as: "restore", now }).importedEventIds;
    }]
  ];

  it.each(intoAcme)("with distinct scope ids, %s lands in acme's scope and counts there (the documented caveat)", (_label, writeIntoAcme) => {
    const log = newLog();
    const acmeIds = writeMany(log, "acme-", acmeWs, 2);
    const globexIds = writeMany(log, "globex-", globexWs, 2);
    const landed = writeIntoAcme(log);
    expect(landed).toHaveLength(3);
    for (const id of landed) expect(log.list().find((event) => event.id === id)?.scope).toEqual(acmeWs);

    const report = rehearseThenApply(log, { rules: { workspace: { maxEvents: 2 } } });

    // maxEvents counts the three in acme's scope, so acme's own two are past retention; globex's scope keeps its count.
    expect(report.tombstoned).toEqual([...acmeIds, landed[0]]);
    expect(report.skipped).toEqual([...globexIds, ...landed.slice(1)]);
  });

  it("tenants that write through the managed service are counted apart: each write takes its node's own scope ref (the documented remedy)", () => {
    const log = newLog();
    const tree = createMemoryScopeTree();
    const service = createManagedMemoryService({ eventLog: log, tree, superAdminIds: ["admin"] });
    const acmeNode = "org:acme/team:ws";
    const globexNode = "org:globex/team:ws";
    for (const path of ["org:acme", acmeNode, "org:globex", globexNode]) service.addNode("admin", { path });
    service.grant("admin", acmeNode, "acme-agent", ["write"]);
    service.grant("admin", globexNode, "globex-agent", ["write"]);
    const say = (writer: string, node: string, text: string) => service.write({ id: writer }, node, { kind: "observe", content: { text } }).id;
    const acmeIds = [say("acme-agent", acmeNode, "acme 1"), say("acme-agent", acmeNode, "acme 2")];
    const globexIds = [1, 2, 3, 4, 5].map((n) => say("globex-agent", globexNode, `globex ${n}`));
    let denied = "";
    try {
      say("globex-agent", acmeNode, "into acme");
    } catch (error) {
      denied = (error as { code?: string }).code ?? "";
    }
    expect(denied).toBe("MMS_ACCESS_DENIED");
    // The service takes no scope from the caller: every event carries its node's scope ref, tenancy fields included.
    expect(log.getEvent(globexIds[0]!)?.scope).toEqual(tree.scopeRefFor(globexNode));
    expect(tree.scopeRefFor(globexNode)).toMatchObject({ scope: "workspace", orgId: "globex" });

    const report = rehearseThenApply(log, { rules: { workspace: { maxEvents: 2 } } });

    expect(report.tombstoned).toEqual(globexIds.slice(0, 3));
    expect(report.skipped).toEqual([...acmeIds, ...globexIds.slice(3)]);
  });

  it("positive twin: within one scope, the oldest events beyond N are still tombstoned, and a second run finds nothing more", () => {
    const log = newLog();
    const ids = writeMany(log, "ada-", ada, 6);

    const report = rehearseThenApply(log, { rules: { user: { maxEvents: 2 } } });

    expect(report.tombstoned).toEqual(ids.slice(0, 4));
    expect(report.skipped).toEqual(ids.slice(4));
    expect(log.listTombstones().map((tombstone) => tombstone.reason)).toEqual(
      Array.from({ length: 4 }, () => "retention policy (user): maxEvents 2 overflow")
    );
    expect(applyRetentionPolicy(log, { rules: { user: { maxEvents: 2 } } }, { now }).tombstoned).toEqual([]);
  });

  it("maxEvents 0 empties each scope of the kind, and only that kind", () => {
    const log = newLog();
    write(log, "ada-1", ada);
    write(log, "bob-1", bob);
    write(log, "acme-1", acmeDefault);

    const report = rehearseThenApply(log, { rules: { user: { maxEvents: 0 } } });

    expect(report.tombstoned).toEqual(["ada-1", "bob-1"]);
    expect(log.isDeleted("acme-1")).toBe(false);
  });
});

describe("retention events whose scope has no id", () => {
  /**
   * A file-backed log holding events whose scope has no id or a blank one. The log's own `append` refuses
   * such a scope, so the file is written as another writer would: the lines are rewritten and the hash
   * chain recomputed, so `verifyChain` passes and nothing but the missing id is wrong.
   */
  function logWithUnscopedEvents(): { log: MemoryEventLog; unscoped: string[]; adaIds: string[] } {
    let adaIds: string[] = [];
    let unscoped: string[] = [];
    const log = fileLogWithEditedScopes((writer) => {
      adaIds = [write(writer, "ada-1", ada), write(writer, "ada-2", ada)];
      unscoped = [write(writer, "no-id-1", ada, 400), write(writer, "no-id-2", ada, 400), write(writer, "blank-id", ada, 400)];
    }, (eventId, scope) => {
      if (eventId.startsWith("no-id")) delete scope.id;
      if (eventId === "blank-id") scope.id = "   ";
    });
    expect(log.getEvent("no-id-1")?.scope.id).toBeUndefined();
    expect(log.getEvent("blank-id")?.scope.id).toBe("   ");
    return { log, unscoped, adaIds };
  }

  it("is never examined: no scope's maxEvents counts it, no limit sweeps it, and the apply agrees with the dry run instead of throwing", () => {
    const { log, unscoped, adaIds } = logWithUnscopedEvents();
    // The unscoped events are newer by seq than Ada's and 400 days old: counted with Ada's they would push
    // her two events past maxEvents 2, and every limit below would sweep them.
    const policy: MemoryRetentionPolicy = { rules: { user: { maxEvents: 2, maxEventsPerKind: 2, maxAgeMs: 30 * DAY, tierFloor: "durable" } } };

    const report = rehearseThenApply(log, policy);

    expect(report.examined).toEqual(adaIds);
    for (const id of unscoped) {
      expect(report.examined).not.toContain(id);
      expect(log.isDeleted(id)).toBe(false);
    }
    // Ada's events are swept by tierFloor only (both unpromoted), never as a count overflow.
    expect(report.tombstoned).toEqual(adaIds);
    expect(reasonOf(log, "ada-1")).toBe("retention policy (user): below tierFloor durable");
    expect(reasonOf(log, "ada-2")).toBe("retention policy (user): below tierFloor durable");
  });

  it("does not count toward a count limit, so the scoped events keep their place", () => {
    const { log, adaIds } = logWithUnscopedEvents();

    const perScope = rehearseThenApply(log, { rules: { user: { maxEvents: 2 } } });
    const perKind = rehearseThenApply(log, { rules: { user: { maxEventsPerKind: 2 } } });

    expect(perScope.tombstoned).toEqual([]);
    expect(perKind.tombstoned).toEqual([]);
    expect(perScope.skipped).toEqual(adaIds);
  });
});

describe("retention maxEventsPerKind: the explicit total across every scope of a kind", () => {
  it("keeps the newest N of the kind together, so one scope's new events push another scope's events out", () => {
    const log = newLog();
    const adaIds = writeMany(log, "ada-", ada, 2);
    const bobIds = writeMany(log, "bob-", bob, 4);

    const report = rehearseThenApply(log, { rules: { user: { maxEventsPerKind: 3 } } });

    expect(report.tombstoned).toEqual([...adaIds, "bob-1"]);
    expect(report.skipped).toEqual(bobIds.slice(1));
    expect(reasonOf(log, "ada-1")).toBe("retention policy (user): maxEventsPerKind 3 overflow");
  });

  it("with both limits, an event past either one is past retention, and the reason names each limit it broke", () => {
    const log = newLog();
    writeMany(log, "ada-", ada, 4);
    writeMany(log, "bob-", bob, 2);

    const report = rehearseThenApply(log, { rules: { user: { maxEvents: 3, maxEventsPerKind: 4 } } });

    expect(report.tombstoned).toEqual(["ada-1", "ada-2"]);
    expect(reasonOf(log, "ada-1")).toBe("retention policy (user): maxEvents 3 overflow; maxEventsPerKind 4 overflow");
    expect(reasonOf(log, "ada-2")).toBe("retention policy (user): maxEventsPerKind 4 overflow");
  });

  it("is validated like maxEvents: a value that is not a non-negative integer throws before anything is appended", () => {
    const log = newLog();
    write(log, "ada-1", ada);
    const codeOf = (policy: MemoryRetentionPolicy, dryRun: boolean) => {
      try {
        applyRetentionPolicy(log, policy, { now, dryRun });
      } catch (error) {
        expect(error).toBeInstanceOf(MemoryMgmtError);
        return (error as MemoryMgmtError).code;
      }
      return "none";
    };
    for (const value of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(codeOf({ rules: { user: { maxEventsPerKind: value } } }, true)).toBe("MMG_INVALID_POLICY");
      expect(codeOf({ rules: { user: { maxEventsPerKind: value } } }, false)).toBe("MMG_INVALID_POLICY");
    }
    expect(log.list().filter((event) => event.kind === "delete")).toEqual([]);
  });
});

describe("retention exemptions, tierFloor and maxAgeMs keep their semantics with per-scope counting", () => {
  it("a promoted event past its scope's limit is exempt unless includePromoted, and it counts in its own scope only", () => {
    const build = () => {
      const log = newLog();
      write(log, "ada-verified", ada);
      promote(log, ada, "ada-verified");
      write(log, "ada-2", ada);
      write(log, "ada-3", ada);
      writeMany(log, "bob-", bob, 5);
      return log;
    };

    const kept = build();
    const report = rehearseThenApply(kept, { rules: { user: { maxEvents: 2 } } });
    expect(report.exempt).toEqual(["ada-verified"]);
    expect(report.tombstoned).toEqual(["bob-1", "bob-2", "bob-3"]);
    expect(kept.isDeleted("ada-verified")).toBe(false);
    expect(kept.isDeleted("ada-2")).toBe(false);
    expect(kept.isDeleted("ada-3")).toBe(false);

    const swept = build();
    const override = rehearseThenApply(swept, { rules: { user: { maxEvents: 2 } }, includePromoted: true });
    expect(override.exempt).toEqual([]);
    expect(override.tombstoned).toEqual(["ada-verified", "bob-1", "bob-2", "bob-3"]);
  });

  it("a promoted event among a scope's newest N takes one of that scope's places, not another scope's", () => {
    const log = newLog();
    write(log, "ada-1", ada);
    write(log, "ada-verified", ada);
    promote(log, ada, "ada-verified");
    writeMany(log, "bob-", bob, 2);

    const report = rehearseThenApply(log, { rules: { user: { maxEvents: 1 } } });

    expect(report.tombstoned).toEqual(["ada-1", "bob-1"]);
    expect(report.skipped).toEqual(["ada-verified", "bob-2"]);
  });

  it("tierFloor sweeps every unpromoted event in every scope, whatever the per-scope count", () => {
    const log = newLog();
    write(log, "ada-verified", ada);
    promote(log, ada, "ada-verified");
    write(log, "ada-note", ada);
    write(log, "bob-verified", bob);
    promote(log, bob, "bob-verified");
    write(log, "bob-note", bob);

    const report = rehearseThenApply(log, { rules: { user: { tierFloor: "durable", maxEvents: 5 } } });

    expect(report.tombstoned).toEqual(["ada-note", "bob-note"]);
    expect(report.skipped).toEqual(["ada-verified", "bob-verified"]);
    expect(reasonOf(log, "bob-note")).toBe("retention policy (user): below tierFloor durable");
  });

  it("maxAgeMs sweeps an old event even in a scope under its limit, and a fresh one never", () => {
    const log = newLog();
    write(log, "ada-old", ada, 100);
    write(log, "ada-fresh", ada, 1);
    write(log, "bob-fresh", bob, 1);

    const report = rehearseThenApply(log, { rules: { user: { maxAgeMs: 30 * DAY, maxEvents: 10 } } });

    expect(report.tombstoned).toEqual(["ada-old"]);
    expect(report.skipped).toEqual(["ada-fresh", "bob-fresh"]);
    expect(reasonOf(log, "ada-old")).toBe(`retention policy (user): maxAgeMs ${30 * DAY} exceeded`);
  });

  it("a policy mixing every limit over several scopes: the dry run and the apply agree, and a second run finds nothing", () => {
    const log = newLog();
    write(log, "ada-old", ada, 400);
    writeMany(log, "ada-", ada, 3);
    write(log, "bob-verified", bob, 400);
    promote(log, bob, "bob-verified");
    writeMany(log, "bob-", bob, 4);
    writeMany(log, "acme-", acmeDefault, 3);
    writeMany(log, "globex-", globexDefault, 3);
    const policy: MemoryRetentionPolicy = {
      rules: {
        user: { maxAgeMs: 365 * DAY, maxEvents: 3, maxEventsPerKind: 8 },
        workspace: { maxEvents: 1, tierFloor: "unverified" }
      }
    };

    const report = rehearseThenApply(log, policy);

    expect(report.tombstoned).toEqual(["ada-old", "bob-1", "acme-1", "acme-2", "globex-1", "globex-2"]);
    expect(report.exempt).toEqual(["bob-verified"]);
    expect(reasonOf(log, "ada-old")).toBe("retention policy (user): maxAgeMs 31536000000 exceeded; maxEvents 3 overflow; maxEventsPerKind 8 overflow");
    expect(reasonOf(log, "bob-1")).toBe("retention policy (user): maxEvents 3 overflow");
    const again = applyRetentionPolicy(log, policy, { now, dryRun: true });
    expect(again.tombstoned).toEqual([]);
    expect(again.exempt).toEqual(["bob-verified"]);
  });
});

describe("PFL-R2-S9-N1: scope keys read only a scope's own fields, so a polluted Object.prototype changes nothing", () => {
  const AUTHORITY_FIELDS = [
    "protocol", "id", "scope", "tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"
  ] as const;
  const TENANCY_FIELDS = AUTHORITY_FIELDS.slice(3);
  type ScopeInput = Parameters<typeof createMemoryScopeRef>[0];

  /**
   * Run `body` while Object.prototype has `field` set to `value`, as a prototype-pollution bug elsewhere in the
   * process would leave it, and remove it afterwards whatever happens. The body only computes: every assertion
   * runs after the prototype is clean again.
   */
  function polluted<T>(field: string, value: unknown, body: () => T): T {
    const proto = Object.prototype as Record<string, unknown>;
    if (Object.hasOwn(proto, field)) throw new Error(`Object.prototype.${field} is already set`);
    proto[field] = value;
    try {
      return body();
    } finally {
      delete proto[field];
    }
  }

  /** Rehearse, then apply, with no assertions (they would run on the polluted prototype). */
  function rehearseAndApply(log: MemoryEventLog, policy: MemoryRetentionPolicy) {
    const tombstonesBefore = log.listTombstones().length;
    const dry = partition(applyRetentionPolicy(log, policy, { now, dryRun: true }));
    const real = partition(applyRetentionPolicy(log, policy, { now }));
    return { dry, real, appended: log.listTombstones().slice(tombstonesBefore).map((tombstone) => tombstone.targetEventId) };
  }

  /** The two accessors a pollution bug can define: a setter that drops what is assigned, or a getter with no setter. */
  const ACCESSORS = ["getter-and-setter", "getter-only"] as const;
  type Accessor = (typeof ACCESSORS)[number];
  const byAccessor = <F extends string>(fields: readonly F[]) => fields.flatMap((field) => ACCESSORS.map((accessor) => [accessor, field] as const));

  /**
   * Run `body` while Object.prototype has `field` as an accessor whose getter returns `value`, with a setter that drops
   * what is assigned ("getter-and-setter") or with no setter, so that an assignment in strict code throws
   * ("getter-only"). Code that copies a scope's own field into a plain object by assignment loses the field under the
   * first and throws under the second. The accessor is removed afterwards whatever happens. The outcome, a value or
   * what was thrown, is returned, so every assertion runs on a clean prototype.
   */
  function underAccessor<T>(field: string, accessor: Accessor, value: unknown, body: () => T): { readonly value: T } | { readonly threw: string } {
    if (Object.hasOwn(Object.prototype, field)) throw new Error(`Object.prototype.${field} is already set`);
    Object.defineProperty(Object.prototype, field, {
      configurable: true,
      get: () => value,
      ...(accessor === "getter-and-setter" ? { set: () => undefined } : {})
    });
    try {
      return { value: body() };
    } catch (error) {
      return { threw: String(error) };
    } finally {
      delete (Object.prototype as Record<string, unknown>)[field];
    }
  }

  it.each(AUTHORITY_FIELDS)("ATTACK: with Object.prototype.%s set, a scope naming that value and one without the field still key apart", (field) => {
    const named = { protocol: "p", id: "shared", scope: "workspace", [field]: "acme" } as unknown as OmegaMemoryScopeRef;
    const bare: Record<string, unknown> = { protocol: "p", id: "shared", scope: "workspace" };
    delete bare[field];
    const without = bare as unknown as OmegaMemoryScopeRef;
    const clean = { named: memoryScopeAuthorityKey(named), bare: memoryScopeAuthorityKey(without), same: sameMemoryScopeAuthority(named, without) };

    const dirty = polluted(field, "acme", () => ({
      named: memoryScopeAuthorityKey(named),
      bare: memoryScopeAuthorityKey(without),
      same: sameMemoryScopeAuthority(named, without)
    }));

    expect(clean.named).not.toBe(clean.bare);
    expect(clean.same).toBe(false);
    expect(dirty).toEqual(clean);
  });

  it("positive twin: on a clean prototype the key is unchanged, the scope's own fields sorted, metadata left out", () => {
    const tagged = createMemoryScopeRef({ id: "default", scope: "workspace", orgId: "acme", workspaceId: "default", metadata: { client: "web" } });
    expect(memoryScopeAuthorityKey(tagged)).toBe(
      JSON.stringify({ id: "default", orgId: "acme", protocol: tagged.protocol, scope: "workspace", workspaceId: "default" })
    );
    expect(memoryScopeAuthorityKey(acmeDefault)).toBe(memoryScopeAuthorityKey(tagged));
    expect(sameMemoryScopeAuthority(acmeDefault, globexDefault)).toBe(false);
  });

  it("a field that only a class's prototype holds is absent from the key, as the docs say (own properties only)", () => {
    class InheritsOrg {
      readonly protocol = acmeDefault.protocol;
      readonly id = "default";
      readonly scope = "workspace" as const;
      readonly workspaceId = "default";
      get orgId(): string {
        return "acme";
      }
    }
    const inherited = new InheritsOrg() as OmegaMemoryScopeRef;
    expect(inherited.orgId).toBe("acme");
    expect(memoryScopeAuthorityKey(inherited)).toBe(
      memoryScopeAuthorityKey(createMemoryScopeRef({ id: "default", scope: "workspace", workspaceId: "default" }))
    );
  });

  it.each(TENANCY_FIELDS)("ATTACK: with Object.prototype.%s set to acme's value, a scope without the field never shares acme's maxEvents count", (field) => {
    const acme = createMemoryScopeRef({ id: "shared", scope: "workspace", [field]: "acme" } as ScopeInput);
    const bare = createMemoryScopeRef({ id: "shared", scope: "workspace" });
    expect(Object.hasOwn(bare, field)).toBe(false);
    const policy: MemoryRetentionPolicy = { rules: { workspace: { maxEvents: 2 } } };
    const build = () => {
      const log = newLog();
      writeMany(log, "acme-", acme, 2); // at its limit
      writeMany(log, "bare-", bare, 5);
      return log;
    };
    const cleanLog = build();
    const clean = rehearseThenApply(cleanLog, policy);
    expect(clean.tombstoned).toEqual(["bare-1", "bare-2", "bare-3"]);

    const dirtyLog = build();
    const dirty = polluted(field, "acme", () => rehearseAndApply(dirtyLog, policy));

    expect(dirty.dry).toEqual(partition(clean));
    expect(dirty.real).toEqual(partition(clean));
    expect(dirty.appended).toEqual(clean.tombstoned);
    expect(dirtyLog.isDeleted("acme-1")).toBe(false);
    expect(dirtyLog.isDeleted("acme-2")).toBe(false);
  });

  it("ATTACK: with Object.prototype.id set, an event whose scope has no id of its own is still never examined", () => {
    const build = () => fileLogWithEditedScopes((writer) => {
      write(writer, "ada-1", ada);
      write(writer, "ada-2", ada);
      write(writer, "no-id-1", ada, 400);
      write(writer, "no-id-2", ada, 400);
    }, (eventId, scope) => {
      if (eventId.startsWith("no-id")) delete scope.id;
    });
    // Counted with Ada's (per kind) the two newer id-less events would push hers out, and maxAgeMs would sweep them.
    const policy: MemoryRetentionPolicy = { rules: { user: { maxEvents: 2, maxEventsPerKind: 2, maxAgeMs: 30 * DAY } } };
    const clean = rehearseThenApply(build(), policy);
    expect(clean.examined).toEqual(["ada-1", "ada-2"]);
    expect(clean.tombstoned).toEqual([]);

    const dirtyLog = build();
    const dirty = polluted("id", "polluted", () => rehearseAndApply(dirtyLog, policy));

    expect(dirty).toEqual({ dry: partition(clean), real: partition(clean), appended: [] });
    expect(dirtyLog.verifyChain().ok).toBe(true);
  });

  it("ATTACK: with Object.prototype.scope set to a kind with a rule, an event whose scope has no kind of its own is never examined", () => {
    const build = () => fileLogWithEditedScopes((writer) => {
      write(writer, "ada-1", ada);
      write(writer, "ada-2", ada);
      write(writer, "no-kind-1", ada, 400);
      write(writer, "no-kind-2", ada, 400);
    }, (eventId, scope) => {
      if (eventId.startsWith("no-kind")) delete scope.scope;
    });
    const policy: MemoryRetentionPolicy = { rules: { user: { maxEvents: 2, maxEventsPerKind: 2, maxAgeMs: 30 * DAY } } };
    const clean = rehearseThenApply(build(), policy);
    expect(clean.examined).toEqual(["ada-1", "ada-2"]);
    expect(clean.tombstoned).toEqual([]);

    const dirtyLog = build();
    const dirty = polluted("scope", "user", () => rehearseAndApply(dirtyLog, policy));

    expect(dirty).toEqual({ dry: partition(clean), real: partition(clean), appended: [] });
    expect(dirtyLog.verifyChain().ok).toBe(true);
  });

  it("ATTACK: with Object.prototype.orgId set to acme's, a consolidation cycle over a scope without an orgId never reads acme's events", () => {
    const acme = createMemoryScopeRef({ id: "default", scope: "workspace", orgId: "acme" });
    const bare = createMemoryScopeRef({ id: "default", scope: "workspace" });
    const build = () => {
      const log = newLog();
      for (const n of [1, 2, 3]) {
        log.append({ id: `acme-${n}`, kind: "observe", scope: acme, producer, recordedAt: NOW, content: { text: "acme's launch code is 1234" } });
      }
      return log;
    };
    const outcome = (log: MemoryEventLog) => {
      const sizeBefore = log.list().length;
      const report = runConsolidationCycle(log, { scope: bare, now });
      return { scanned: report.scanned, candidates: report.consolidatedCandidates.length, appended: log.list().length - sizeBefore };
    };
    const ownCycle = outcome(build());
    expect(ownCycle).toEqual({ scanned: 0, candidates: 0, appended: 0 });
    const acmeLog = build();
    expect(runConsolidationCycle(acmeLog, { scope: acme, now }).scanned).toBe(3); // positive twin: acme's own cycle reads them

    const dirtyLog = build();
    const dirty = polluted("orgId", "acme", () => outcome(dirtyLog));

    expect(dirty).toEqual(ownCycle);
  });

  it.each(byAccessor(AUTHORITY_FIELDS))("ATTACK: with a %s accessor for %s on Object.prototype, a scope naming acme's value and one without the field still key apart", (accessor, field) => {
    const named = { protocol: "p", id: "shared", scope: "workspace", [field]: "acme" } as unknown as OmegaMemoryScopeRef;
    const bare: Record<string, unknown> = { protocol: "p", id: "shared", scope: "workspace" };
    delete bare[field];
    const without = bare as unknown as OmegaMemoryScopeRef;
    const keys = () => ({ named: memoryScopeAuthorityKey(named), bare: memoryScopeAuthorityKey(without), same: sameMemoryScopeAuthority(named, without) });
    const clean = keys();

    const dirty = underAccessor(field, accessor, "acme", keys);

    expect(clean.same).toBe(false);
    expect(dirty).toEqual({ value: clean });
  });

  /** acme's scope at its maxEvents limit (2), then 5 events in a scope with the same id and kind but no `field`. */
  const acmeAtLimitThenBareFlood = (field: (typeof TENANCY_FIELDS)[number]) => {
    const acme = createMemoryScopeRef({ id: "shared", scope: "workspace", [field]: "acme" } as ScopeInput);
    const bare = createMemoryScopeRef({ id: "shared", scope: "workspace" });
    expect(Object.hasOwn(bare, field)).toBe(false);
    const log = newLog();
    writeMany(log, "acme-", acme, 2);
    writeMany(log, "bare-", bare, 5);
    return log;
  };
  const twoPerScope: MemoryRetentionPolicy = { rules: { workspace: { maxEvents: 2 } } };

  it.each(byAccessor(TENANCY_FIELDS))("ATTACK: with a %s accessor for %s on Object.prototype, a dry run keeps acme's events out of the bare scope's maxEvents count and does not throw", (accessor, field) => {
    const clean = applyRetentionPolicy(acmeAtLimitThenBareFlood(field), twoPerScope, { now, dryRun: true });
    expect(clean.tombstoned).toEqual(["bare-1", "bare-2", "bare-3"]);

    const dirtyLog = acmeAtLimitThenBareFlood(field);
    const dirty = underAccessor(field, accessor, "acme", () => partition(applyRetentionPolicy(dirtyLog, twoPerScope, { now, dryRun: true })));

    expect(dirty).toEqual({ value: partition(clean) });
  });

  // The apply appends through the log, whose own code this change does not touch. The log hashes each event by
  // assigning its fields into a plain object (event-log/hash-chain.ts), so under such an accessor any append of an
  // event that has the field, a delete event in acme's scope as much as a plain write there, throws (getter only) or
  // is hashed without it, and the chain then fails to verify. acme stays within its limit here, so the run appends
  // delete events in the bare scope only. The log also reads a producer's agentId and processId through the prototype
  // (normalizeProducer), so those two touch every append and are left out; the dry run above covers all nine.
  const LOG_PRODUCER_FIELDS: readonly string[] = ["agentId", "processId"];
  it.each(byAccessor(TENANCY_FIELDS.filter((field) => !LOG_PRODUCER_FIELDS.includes(field))))("ATTACK: with a %s accessor for %s on Object.prototype, the apply tombstones only the bare scope's oldest events, and the chain verifies", (accessor, field) => {
    const clean = rehearseThenApply(acmeAtLimitThenBareFlood(field), twoPerScope);
    expect(clean.tombstoned).toEqual(["bare-1", "bare-2", "bare-3"]);

    const dirtyLog = acmeAtLimitThenBareFlood(field);
    const dirty = underAccessor(field, accessor, "acme", () => rehearseAndApply(dirtyLog, twoPerScope));

    expect(dirty).toEqual({ value: { dry: partition(clean), real: partition(clean), appended: clean.tombstoned } });
    expect(dirtyLog.isDeleted("acme-1")).toBe(false);
    expect(dirtyLog.isDeleted("acme-2")).toBe(false);
    expect(dirtyLog.verifyChain().ok).toBe(true);
  });

  it.each(byAccessor(TENANCY_FIELDS))("ATTACK: with a %s accessor for %s on Object.prototype, a consolidation cycle over a scope without the field never reads acme's events or copies their text", (accessor, field) => {
    const acme = createMemoryScopeRef({ id: "default", scope: "workspace", [field]: "acme" } as ScopeInput);
    const bare = createMemoryScopeRef({ id: "default", scope: "workspace" });
    const build = () => {
      const log = newLog();
      for (const n of [1, 2, 3]) {
        log.append({ id: `acme-${n}`, kind: "observe", scope: acme, producer, recordedAt: NOW, content: { text: "acme secret: the vault code is 4471" } });
      }
      return log;
    };
    const outcome = (log: MemoryEventLog) => {
      const sizeBefore = log.list().length;
      const report = runConsolidationCycle(log, { scope: bare, now });
      return { scanned: report.scanned, candidates: report.consolidatedCandidates.length, appended: log.list().length - sizeBefore };
    };
    const clean = outcome(build());
    expect(clean).toEqual({ scanned: 0, candidates: 0, appended: 0 });
    expect(runConsolidationCycle(build(), { scope: acme, now }).scanned).toBe(3); // positive twin: acme's own cycle reads them

    const dirtyLog = build();
    const dirty = underAccessor(field, accessor, "acme", () => outcome(dirtyLog));

    expect(dirty).toEqual({ value: clean });
    expect(dirtyLog.list().filter((event) => !event.id.startsWith("acme-") && JSON.stringify(event.content ?? {}).includes("vault code"))).toEqual([]);
  });

  /** Ada's two events, plus two older ones whose scope lost `field` (its id, or its kind) in the file. */
  const adaWithTwoBareEvents = (field: "id" | "scope") => fileLogWithEditedScopes((writer) => {
    write(writer, "ada-1", ada);
    write(writer, "ada-2", ada);
    write(writer, "bare-1", ada, 400);
    write(writer, "bare-2", ada, 400);
  }, (eventId, scope) => {
    if (eventId.startsWith("bare-")) delete scope[field];
  });

  it.each(byAccessor(["id", "scope"] as const))("ATTACK: with a %s accessor for %s on Object.prototype, an event whose scope lacks that field of its own is never examined, and the run does not throw", (accessor, field) => {
    const policy: MemoryRetentionPolicy = { rules: { user: { maxEvents: 2, maxEventsPerKind: 2, maxAgeMs: 30 * DAY } } };
    const clean = rehearseThenApply(adaWithTwoBareEvents(field), policy);
    expect(clean.examined).toEqual(["ada-1", "ada-2"]);
    expect(clean.tombstoned).toEqual([]);

    const dirtyLog = adaWithTwoBareEvents(field);
    const dirty = underAccessor(field, accessor, field === "id" ? "polluted" : "user", () => rehearseAndApply(dirtyLog, policy));

    expect(dirty).toEqual({ value: { dry: partition(clean), real: partition(clean), appended: [] } });
    expect(dirtyLog.verifyChain().ok).toBe(true);
  });

  it("ATTACK: with a callable toJSON on Object.prototype, two orgs' scopes still key apart and each key is unchanged", () => {
    const acme = createMemoryScopeRef({ id: "default", scope: "workspace", orgId: "acme" });
    const globex = createMemoryScopeRef({ id: "default", scope: "workspace", orgId: "globex" });
    const keys = () => ({ acme: memoryScopeAuthorityKey(acme), globex: memoryScopeAuthorityKey(globex) });
    const clean = keys();

    const dirty = polluted("toJSON", () => "one key for every scope", keys);

    expect(clean.acme).not.toBe(clean.globex);
    expect(dirty).toEqual(clean);
  });

  it("positive twin: canonicalSha256 hashes a value as the event log's own hash does, an own __proto__ key left out, so bundle hashes are unchanged", () => {
    const value = { ...JSON.parse('{"b":1,"__proto__":{"x":2},"a":[{"d":null,"c":"s"}]}'), z: undefined };
    expect(Object.hasOwn(value, "__proto__")).toBe(true);
    expect(canonicalSha256(value)).toBe(hashCanonical(value));
    expect(canonicalSha256(value)).toBe(createHash("sha256").update('{"a":[{"c":"s","d":null}],"b":1}').digest("hex"));
  });
});
