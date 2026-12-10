import { closeSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { PromotionDecision } from "../contracts.js";
import type { MemoryEventLogOptions } from "./event-log.js";
import type { MemoryEvent, MemoryEventLog } from "./index.js";

// Observe production writes only after fixture setup. Real files and real reads remain in use.
const audit = vi.hoisted(() => ({ enabled: false, writes: 0, truncates: 0, flushes: 0, chmods: 0 }));
// Arm only for one named file. The guard reader must never consume the append-close fault.
const appendClose = vi.hoisted(() => ({
  file: undefined as string | undefined,
  appendFd: undefined as number | undefined,
  // The descriptor the rollback helper opens (O_WRONLY | O_NOFOLLOW, no append) while it is open; it can reuse the append descriptor's number.
  truncateFd: undefined as number | undefined,
  truncateOpens: 0,
  truncateCloses: 0,
  readers: new Set<number>(),
  remaining: 0,
  readerOpens: 0,
  readerCloses: 0,
  appendCloses: 0,
  writtenBytes: 0,
  flushes: 0,
  bytesAtClose: undefined as string | undefined,
  rollbackFault: undefined as "throw" | "noop" | undefined,
  rollbackError: undefined as Error | undefined,
  thrown: [] as Error[],
  steps: [] as string[]
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      if (appendClose.file !== undefined && args[0] === appendClose.file) {
        const flags = args[1];
        if (typeof flags === "number" && (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) === actual.constants.O_WRONLY
          && (flags & actual.constants.O_NOFOLLOW) !== 0 && (flags & actual.constants.O_APPEND) === 0) {
          appendClose.truncateFd = fd;
          appendClose.truncateOpens += 1;
          appendClose.steps.push("rollback-open");
        } else if (args[1] === "a" || args[1] === "a+" || (typeof args[1] === "number" && (args[1] & actual.constants.O_APPEND) !== 0)) { // the append open carries numeric flags (no-follow, append)
          appendClose.appendFd = fd;
          appendClose.steps.push("append-open");
        } else if (args[1] === "r") {
          appendClose.readers.add(fd);
          appendClose.readerOpens += 1;
          appendClose.steps.push("reader-open");
        }
      }
      return fd;
    },
    writeSync: (fd: number, ...rest: unknown[]) => {
      if (audit.enabled) audit.writes += 1;
      const written = (actual.writeSync as (fd: number, ...args: unknown[]) => number)(fd, ...rest);
      if (fd === appendClose.appendFd) {
        appendClose.writtenBytes += written;
        appendClose.steps.push("append-write");
      }
      return written;
    },
    truncateSync: (file: Parameters<typeof actual.truncateSync>[0], len?: number) => {
      if (audit.enabled) audit.truncates += 1;
      // A cut by path follows a link planted after a check; a step here fails the sequence assertions.
      if (appendClose.file !== undefined && file === appendClose.file) appendClose.steps.push("rollback-path");
      actual.truncateSync(file, len);
    },
    ftruncateSync: (fd: number, len?: number) => {
      if (audit.enabled) audit.truncates += 1;
      if (fd === appendClose.truncateFd) {
        // The rollback helper's own descriptor: the injected failure or no-op applies here.
        appendClose.steps.push("rollback-truncate");
        const fault = appendClose.rollbackFault;
        appendClose.rollbackFault = undefined;
        if (fault === "throw") {
          const error = Object.assign(new Error("EIO: injected rollback failure on the truncate descriptor"), { code: "EIO", syscall: "ftruncate" });
          appendClose.rollbackError = error;
          throw error;
        }
        if (fault === "noop") return;
      }
      actual.ftruncateSync(fd, len);
      if (fd === appendClose.appendFd && fd !== appendClose.truncateFd) appendClose.steps.push("rollback-fd");
    },
    fsyncSync: (fd: number) => {
      if (audit.enabled) audit.flushes += 1;
      actual.fsyncSync(fd);
      if (fd === appendClose.appendFd) {
        appendClose.flushes += 1;
        appendClose.steps.push("append-fsync");
      }
    },
    fchmodSync: (fd: number, mode: number) => {
      if (audit.enabled) audit.chmods += 1;
      return actual.fchmodSync(fd, mode);
    },
    closeSync: vi.fn((fd: number) => {
      actual.closeSync(fd);
      if (fd === appendClose.truncateFd) {
        // Checked before the append descriptor: the helper's descriptor can reuse the number of the closed append descriptor.
        appendClose.truncateFd = undefined;
        appendClose.truncateCloses += 1;
        appendClose.steps.push("rollback-close");
        return;
      }
      if (appendClose.readers.delete(fd)) {
        appendClose.readerCloses += 1;
        appendClose.steps.push("reader-close");
      }
      if (fd === appendClose.appendFd) {
        appendClose.appendCloses += 1;
        appendClose.steps.push("append-close");
        if (appendClose.remaining > 0 && appendClose.file !== undefined) {
          appendClose.remaining -= 1;
          // The real append descriptor is already released. Observe the complete line before rollback.
          appendClose.bytesAtClose = actual.readFileSync(appendClose.file, "utf8");
          const error = Object.assign(new Error("EIO: injected append-descriptor close failure"), { code: "EIO", syscall: "close" });
          appendClose.thrown.push(error);
          throw error;
        }
      }
    })
  };
});

const { createGroundTruthContract, createGroundTruthReceipt, createMemoryScopeRef, createPromotionDecision } = await import("../contracts.js");
const { createMemoryEventLog, MemoryEventLogError } = await import("./index.js");
const { hydrateMemoryLog, persistEvent } = await import("./persistence.js");

const dirs: string[] = [];
const logs: MemoryEventLog[] = [];
afterEach(async () => {
  audit.enabled = false;
  vi.mocked(closeSync).mockClear();
  Object.assign(appendClose, {
    file: undefined, appendFd: undefined, truncateFd: undefined, truncateOpens: 0, truncateCloses: 0, remaining: 0, readerOpens: 0, readerCloses: 0,
    appendCloses: 0, writtenBytes: 0, flushes: 0, bytesAtClose: undefined,
    rollbackFault: undefined, rollbackError: undefined
  });
  appendClose.readers.clear();
  appendClose.thrown.length = 0;
  appendClose.steps.length = 0;
  while (logs.length > 0) logs.pop()!.close?.();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const now = () => "2026-11-04T00:00:00.000Z";
const scope = createMemoryScopeRef({ id: "scope-torn-tail", scope: "agent", orgId: "synthetic-org", agentId: "a" });
const producer = { id: "synthetic-writer", source: "learning" as const };
const REFUSAL = "Refusing to append to a memory event log with an un-terminated trailing line.";

async function jsonlFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-torn-tail-merge-"));
  dirs.push(dir);
  return path.join(dir, "events.jsonl");
}

function openLog(
  filePath?: string,
  options: Pick<MemoryEventLogOptions, "fsync" | "isPromotionDecisionEffective"> = {}
): MemoryEventLog {
  const log = createMemoryEventLog({ vectorCache: false, now, anchor: false /* these fixtures cut the file by hand, with no anchor to disagree */, ...(filePath === undefined ? {} : { filePath }), ...options });
  logs.push(log);
  return log;
}

function add(log: MemoryEventLog, id: string, text: string): MemoryEvent {
  return log.append({ id, kind: "claim", scope, producer, content: { text } });
}

function fixtureEvents(): [MemoryEvent, MemoryEvent] {
  const log = openLog();
  return [add(log, "target", "synthetic café 漢字"), add(log, "torn-A", "synthetic unacknowledged tail")];
}

// Same public contract/receipt/decision pattern as event-log-scale.test.ts; synthetic fixture only.
function promotionFor(subjectId: string): PromotionDecision {
  const contract = createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"],
    requiredEvidenceRefs: ["synthetic-exec-log"]
  });
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id: subjectId },
    contract,
    verifier: { id: "synthetic-exec-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "synthetic-exec-check", status: "passed", assertions: ["synthetic fixture assertion"], evidenceRefs: ["synthetic-exec-log"] }]
  });
  return createPromotionDecision({
    decision: "promote",
    subject: { kind: "memory", id: subjectId },
    reason: "synthetic promotion fixture",
    groundTruthReceipts: [receipt]
  });
}

function hydrate(file: string, strict = false, readOnly = false) {
  const events: MemoryEvent[] = [];
  const report = hydrateMemoryLog(file, strict, (event) => { events.push(event); }, () => events.length, readOnly);
  return { events, report };
}

function startAudit(): void {
  Object.assign(audit, { enabled: true, writes: 0, truncates: 0, flushes: 0, chmods: 0 });
}

function expectNoHydrationWrites(): void {
  expect(audit).toMatchObject({ writes: 0, truncates: 0, flushes: 0, chmods: 0 });
}

function thrownBy(fn: () => unknown): unknown {
  try { fn(); } catch (error) { return error; }
  return undefined;
}

function quarantinedRaw(raw: string): string {
  return raw.length > 200 ? `${raw.slice(0, 200)}...` : raw;
}

describe("KI13: missing LF is a torn record, even when the event is complete JSON", () => {
  for (const withPrefix of [false, true]) {
    it(`R1 (${withPrefix ? "Unicode prefix" : "tail alone"}): a complete valid tail is not committed and is truncated`, async () => {
      const file = await jsonlFile();
      const [target, tail] = fixtureEvents();
      const prefix = withPrefix ? `${JSON.stringify(target)}\n` : "";
      const fragment = JSON.stringify(withPrefix ? tail : target);
      writeFileSync(file, prefix + fragment);

      const { events, report } = hydrate(file);
      expect(report).toEqual({
        filePath: file,
        totalLines: withPrefix ? 2 : 1,
        loadedEvents: withPrefix ? 1 : 0,
        quarantined: [{
          line: withPrefix ? 2 : 1,
          code: "torn_trailing",
          reason: "un-terminated trailing line (partial write)",
          raw: quarantinedRaw(fragment)
        }],
        truncatedTornTail: true,
        tornTail: true
      });
      expect(events).toEqual(withPrefix ? [target] : []);
      expect(readFileSync(file)).toEqual(Buffer.from(prefix, "utf8"));
    });
  }

  for (const kind of ["delete", "redact"] as const) {
    it(`R2-${kind}: torn A, reload, acknowledged B, reload keeps the removal instead of resurrecting content`, async () => {
      const file = await jsonlFile();
      const original = openLog(file);
      const target = add(original, "target", "synthetic café 漢字 to remove");
      const tail = add(original, "torn-A", "synthetic tail A");
      const complete = readFileSync(file, "utf8");
      original.close?.();
      // Arrange the persisted bytes of an incomplete append: valid JSON A, but no final LF.
      writeFileSync(file, complete.slice(0, -1));

      const recovered = openLog(file);
      // Deliberately do not stop at a load-report assertion: exercise the entire merge sequence.
      const acknowledged = recovered.append({
        id: `acknowledged-${kind}-B`, kind, scope, producer, targetEventId: target.id, reason: "synthetic removal"
      });
      expect(kind === "delete" ? recovered.isDeleted(target.id) : recovered.isRedacted(target.id)).toBe(true);
      recovered.close?.();

      const reopened = openLog(file);
      expect(kind === "delete" ? reopened.isDeleted(target.id) : reopened.isRedacted(target.id)).toBe(true);
      expect(reopened.getEvent(acknowledged.id)).toEqual(acknowledged);
      expect(reopened.listTombstones()).toEqual([
        expect.objectContaining({ kind, targetEventId: target.id, tombstoneEventId: acknowledged.id })
      ]);
      expect(reopened.getEvent(tail.id)).toBeUndefined();
      expect(reopened.list()).toEqual([target, acknowledged]);
      expect(acknowledged.seq).toBe(1);
      expect(acknowledged.prevEventHash).toBe(target.eventHash);
      expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 2 });
      expect(reopened.loadReport()).toMatchObject({ loadedEvents: 2, quarantined: [], truncatedTornTail: false });
    });
  }

  it("R3-promote: a public promote acknowledged after torn-tail recovery retains its effective tier after reload", async () => {
    const file = await jsonlFile();
    const effectiveDecisionIds = new Set<string>();
    const isPromotionDecisionEffective = vi.fn((decision: PromotionDecision) => effectiveDecisionIds.has(decision.id));
    const options = { isPromotionDecisionEffective };
    const original = openLog(file, options);
    const target = add(original, "target", "synthetic café 漢字 to promote");
    expect(original.effectiveTier(target.id)).toBe("unverified");
    const tail = add(original, "torn-A", "synthetic tail A");
    const complete = readFileSync(file, "utf8");
    original.close?.();
    writeFileSync(file, complete.slice(0, -1));

    const recovered = openLog(file, options);
    expect(recovered.effectiveTier(target.id)).toBe("unverified");
    const promotionDecision = promotionFor(target.id);
    effectiveDecisionIds.add(promotionDecision.id);
    // Use the public admission/hash-chain path, not a merely revivable promote envelope.
    // As in R2, do not stop on the first load report before attempting B and the final reload.
    const promotion = recovered.append({
      id: "acknowledged-promote-B", kind: "promote", scope, producer,
      targetEventId: target.id, promotionDecision
    });
    expect(recovered.effectiveTier(target.id)).toBe("durable");
    expect(isPromotionDecisionEffective).toHaveBeenCalledWith(promotionDecision);
    recovered.close?.();
    isPromotionDecisionEffective.mockClear();

    const reopened = openLog(file, options);
    expect(reopened.effectiveTier(target.id)).toBe("durable");
    expect(isPromotionDecisionEffective).toHaveBeenCalledWith(promotionDecision);
    expect(reopened.getEvent(promotion.id)).toEqual(promotion);
    expect(reopened.list().filter((event) => event.kind === "promote" && event.targetEventId === target.id)).toEqual([promotion]);
    expect(reopened.getEvent(tail.id)).toBeUndefined();
    expect(reopened.list()).toEqual([target, promotion]);
    expect(promotion.seq).toBe(1);
    expect(promotion.prevEventHash).toBe(target.eventHash);
    expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 2 });
    expect(reopened.loadReport()).toMatchObject({ loadedEvents: 2, quarantined: [], truncatedTornTail: false });
    // The same resolver governs the reopened view; an ineffective decision must not count.
    effectiveDecisionIds.delete(promotionDecision.id);
    expect(reopened.effectiveTier(target.id)).toBe("unverified");
    effectiveDecisionIds.add(promotionDecision.id);
    expect(reopened.effectiveTier(target.id)).toBe("durable");
  });

  it("R4-strict: a complete valid tail fails closed without changing the file or committing the tail", async () => {
    const file = await jsonlFile();
    const [target, tail] = fixtureEvents();
    const bytes = Buffer.from(`${JSON.stringify(target)}\n${JSON.stringify(tail)}`);
    writeFileSync(file, bytes);
    const committed: MemoryEvent[] = [];
    startAudit();
    const error = thrownBy(() => hydrateMemoryLog(file, true, (event) => { committed.push(event); }, () => committed.length));
    expect(error).toBeInstanceOf(MemoryEventLogError);
    expect(error).toMatchObject({ code: "MEV_CORRUPT_PERSISTENCE" });
    expect((error as Error).message).toMatch(/strictLoad/);
    expect(committed).toEqual([target]);
    expectNoHydrationWrites();
    expect(readFileSync(file)).toEqual(bytes);
  });

  it("R5-readOnly: a complete valid tail is quarantined and omitted without any recovery write", async () => {
    const file = await jsonlFile();
    const [target, tail] = fixtureEvents();
    const bytes = Buffer.from(`${JSON.stringify(target)}\n${JSON.stringify(tail)}`);
    writeFileSync(file, bytes);
    startAudit();
    const { events, report } = hydrate(file, false, true);
    expect(events).toEqual([target]);
    expect(report).toMatchObject({
      totalLines: 2, loadedEvents: 1, truncatedTornTail: false,
      quarantined: [{ line: 2, code: "torn_trailing", raw: quarantinedRaw(JSON.stringify(tail)) }]
    });
    expectNoHydrationWrites();
    expect(readFileSync(file)).toEqual(bytes);
  });

  for (const suffix of ["valid-event", "partial-json", "whitespace", "bare-cr"] as const) {
    for (const doFsync of [false, true]) {
      it(`R6-append (${suffix}, fsync=${doFsync}): refuses a non-LF tail before writing and without inserting a separator`, async () => {
        const file = await jsonlFile();
        const [target, tail] = fixtureEvents();
        const fragments = { "valid-event": JSON.stringify(tail), "partial-json": '{"id":', whitespace: " \t", "bare-cr": "\r" };
        const bytes = Buffer.from(`${JSON.stringify(target)}\n${fragments[suffix]}`);
        writeFileSync(file, bytes);
        const unrestored = vi.fn();
        startAudit();
        const error = thrownBy(() => persistEvent(file, tail, doFsync, unrestored));
        expect(error).toBeInstanceOf(MemoryEventLogError);
        expect(error).toMatchObject({ code: "MEV_CORRUPT_PERSISTENCE", message: REFUSAL });
        expect(audit).toMatchObject({ writes: 0, truncates: 0, flushes: 0 });
        expect(unrestored).not.toHaveBeenCalled();
        expect(readFileSync(file)).toEqual(bytes);
      });
    }
  }

  for (const withPrefix of [false, true]) {
    it(`R7-whitespace (${withPrefix ? "prefix" : "alone"}): an unterminated blank fragment is still torn`, async () => {
      const file = await jsonlFile();
      const [target] = fixtureEvents();
      const prefix = withPrefix ? `${JSON.stringify(target)}\n` : "";
      writeFileSync(file, `${prefix} \t\r`);
      const { events, report } = hydrate(file);
      expect(events).toEqual(withPrefix ? [target] : []);
      expect(report).toMatchObject({
        loadedEvents: withPrefix ? 1 : 0, truncatedTornTail: true,
        quarantined: [{ line: withPrefix ? 2 : 1, code: "torn_trailing", raw: " \t\r" }]
      });
      expect(readFileSync(file, "utf8")).toBe(prefix);
    });
  }
});

describe("KI13 positive controls (not claimed as RED discriminators)", () => {
  for (const existingEmptyFile of [false, true]) {
    for (const doFsync of [false, true]) {
      it(`P1-normal (empty=${existingEmptyFile}, fsync=${doFsync}): new/empty and terminated appends preserve exact JSONL`, async () => {
        const file = await jsonlFile();
        const [first, second] = fixtureEvents();
        if (existingEmptyFile) writeFileSync(file, "");
        const unrestored = vi.fn();
        startAudit();
        persistEvent(file, first, doFsync, unrestored);
        persistEvent(file, second, doFsync, unrestored);
        expect(audit).toMatchObject({ writes: 2, truncates: 0, flushes: doFsync ? 2 : 0 });
        expect(unrestored).not.toHaveBeenCalled();
        expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
        const { events, report } = hydrate(file);
        expect(events).toEqual([first, second]);
        expect(report).toMatchObject({ totalLines: 2, loadedEvents: 2, quarantined: [], truncatedTornTail: false });
      });
    }
  }

  for (const mode of ["writable", "strict", "readOnly"] as const) {
    it(`P2-partial (${mode}): existing partial-JSON torn handling is unchanged`, async () => {
      const file = await jsonlFile();
      const [target] = fixtureEvents();
      const prefix = `${JSON.stringify(target)}\n`;
      const fragment = '{"protocol":"omega-memory-event/v0","id":';
      const bytes = Buffer.from(prefix + fragment);
      writeFileSync(file, bytes);
      startAudit();
      if (mode === "strict") {
        expect(thrownBy(() => hydrate(file, true))).toMatchObject({ code: "MEV_CORRUPT_PERSISTENCE" });
        expectNoHydrationWrites();
        expect(readFileSync(file)).toEqual(bytes);
      } else {
        const { events, report } = hydrate(file, false, mode === "readOnly");
        expect(events).toEqual([target]);
        expect(report).toMatchObject({
          totalLines: 2, loadedEvents: 1, truncatedTornTail: mode === "writable",
          quarantined: [{ line: 2, code: "torn_trailing", reason: "un-terminated trailing line (partial write)", raw: fragment }]
        });
        expect(readFileSync(file)).toEqual(mode === "writable" ? Buffer.from(prefix) : bytes);
        if (mode === "readOnly") expectNoHydrationWrites();
        else expect(audit).toMatchObject({ writes: 0, truncates: 1, flushes: 0, chmods: 0 });
      }
    });
  }

  it("P3-terminated: invalid JSON, invalid events and blank lines retain their existing behavior", async () => {
    const file = await jsonlFile();
    const [target] = fixtureEvents();
    const bytes = Buffer.from(`${JSON.stringify(target)}\nnot-json\n{}\n \t\r\n`);
    writeFileSync(file, bytes);
    startAudit();
    const { events, report } = hydrate(file);
    expect(events).toEqual([target]);
    expect(report).toEqual({
      filePath: file, totalLines: 4, loadedEvents: 1, truncatedTornTail: false, tornTail: false,
      quarantined: [
        { line: 2, code: "invalid_json", reason: "not valid JSON", raw: "not-json" },
        { line: 3, code: "invalid_event", reason: "not a well-formed MemoryEvent", raw: "{}" }
      ]
    });
    expectNoHydrationWrites();
    expect(readFileSync(file)).toEqual(bytes);
  });

  for (const doFsync of [false, true]) {
    it(`P4-append-close (fsync=${doFsync}): the append descriptor fails only after writing, then rollback through a no-follow descriptor and retry preserve the removal`, async () => {
      const file = await jsonlFile();
      const log = openLog(file, { fsync: doFsync });
      const target = add(log, "target", "synthetic content to delete");
      const neighbour = add(log, "neighbour", "synthetic retained neighbour");
      const bytesBefore = readFileSync(file, "utf8");
      const removal = {
        id: "append-close-delete", kind: "delete" as const, scope, producer,
        targetEventId: target.id, reason: "synthetic removal after close fault"
      };
      appendClose.file = file;
      appendClose.remaining = 1;
      startAudit();

      const error = thrownBy(() => log.append(removal));
      expect(appendClose.thrown).toHaveLength(1);
      expect(error).toBe(appendClose.thrown[0]);
      expect(error).toMatchObject({ code: "EIO", syscall: "close" });
      expect(appendClose.remaining).toBe(0);
      expect(appendClose.appendCloses).toBe(1);
      // The cut-back opens one descriptor of its own (no-follow, write-only) and closes it, after the append close.
      expect(appendClose.truncateOpens).toBe(1);
      expect(appendClose.truncateCloses).toBe(1);
      expect(appendClose.truncateFd).toBeUndefined();
      expect(appendClose.writtenBytes).toBeGreaterThan(0);
      expect(appendClose.flushes).toBe(doFsync ? 1 : 0);
      // P4 retains its allowance for the old separate reader; P5 below forbids that extra close.
      // If present, a reader must never consume the fault or substitute for the real append close.
      expect([0, 1]).toContain(appendClose.readerOpens);
      expect(appendClose.readerCloses).toBe(appendClose.readerOpens);
      expect(appendClose.readers.size).toBe(0);
      expect(appendClose.steps).toEqual([
        "append-open",
        ...(appendClose.readerOpens === 0 ? [] : ["reader-open", "reader-close"]),
        "append-write",
        ...(doFsync ? ["append-fsync"] : []),
        "append-close", "rollback-open", "rollback-truncate", "rollback-close"
      ]);
      expect(audit).toMatchObject({ writes: 1, truncates: 1, flushes: doFsync ? 1 : 0 });
      expect(appendClose.bytesAtClose).toBeDefined();
      expect(appendClose.bytesAtClose!.startsWith(bytesBefore)).toBe(true);
      expect(appendClose.bytesAtClose!.endsWith("\n")).toBe(true);
      expect(Buffer.byteLength(appendClose.bytesAtClose!, "utf8")).toBe(Buffer.byteLength(bytesBefore, "utf8") + appendClose.writtenBytes);
      expect(readFileSync(file, "utf8")).toBe(bytesBefore);
      expect(log.isDeleted(target.id)).toBe(false);
      expect(log.getEvent(removal.id)).toBeUndefined();
      expect(log.listTombstones()).toEqual([]);
      expect(log.list()).toEqual([target, neighbour]);

      // Keep the fault snapshot, but stop descriptor tracking before the successful retry.
      appendClose.file = undefined;
      appendClose.appendFd = undefined;
      appendClose.truncateFd = undefined;
      audit.enabled = false;
      const retried = log.append(removal);
      expect(retried.seq).toBe(2);
      expect(retried.prevEventHash).toBe(neighbour.eventHash);
      expect(log.isDeleted(target.id)).toBe(true);
      // Same explicit id and fixed clock: the complete failed line was precisely this event.
      expect(appendClose.bytesAtClose).toBe(`${bytesBefore}${JSON.stringify(retried)}\n`);
      expect(readFileSync(file, "utf8")).toBe(appendClose.bytesAtClose);
      expect(appendClose.thrown).toHaveLength(1);
      log.close?.();

      const reopened = openLog(file, { fsync: doFsync });
      expect(reopened.isDeleted(target.id)).toBe(true);
      expect(reopened.getEvent(retried.id)).toEqual(retried);
      expect(reopened.listTombstones()).toEqual([
        expect.objectContaining({ kind: "delete", targetEventId: target.id, tombstoneEventId: retried.id })
      ]);
      expect(reopened.list()).toEqual([target, neighbour, retried]);
      expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
      expect(reopened.loadReport()).toMatchObject({ totalLines: 3, loadedEvents: 3, quarantined: [], truncatedTornTail: false });
    });
  }

  for (const doFsync of [false, true]) {
    for (const outcome of ["success", "close-rollback", "close-truncate-failure", "close-truncate-noop"] as const) {
      it(`P5-close-sequence (${outcome}, fsync=${doFsync}): the append descriptor closes after the write and gated flush, and a rollback closes only its own no-follow descriptor, after that`, async () => {
        const file = await jsonlFile();
        const [target, next] = fixtureEvents();
        const bytesBefore = `${JSON.stringify(target)}\n`;
        const line = `${JSON.stringify(next)}\n`;
        writeFileSync(file, bytesBefore);
        const closeFails = outcome !== "success";
        const unrestored = outcome === "close-truncate-failure" || outcome === "close-truncate-noop";
        appendClose.file = file;
        appendClose.remaining = closeFails ? 1 : 0;
        appendClose.rollbackFault = outcome === "close-truncate-failure" ? "throw" : outcome === "close-truncate-noop" ? "noop" : undefined;
        const onUnrestored = vi.fn(() => { appendClose.steps.push("unrestored"); });
        const closeSpy = vi.mocked(closeSync);
        closeSpy.mockClear();
        startAudit();

        const error = thrownBy(() => persistEvent(file, next, doFsync, onUnrestored));
        expect(appendClose.appendFd).toBeDefined();
        // Global call history, not just appendCloses: an earlier reader close must fail this control.
        // A failed close adds the rollback helper's own descriptor, closed after the append descriptor.
        expect(appendClose.truncateOpens).toBe(closeFails ? 1 : 0);
        expect(appendClose.truncateCloses).toBe(closeFails ? 1 : 0);
        expect(appendClose.truncateFd).toBeUndefined();
        expect(closeSpy.mock.calls).toHaveLength(closeFails ? 2 : 1);
        expect(closeSpy.mock.calls[0]).toEqual([appendClose.appendFd]);
        expect(appendClose.readerOpens).toBe(0);
        expect(appendClose.readerCloses).toBe(0);
        expect(appendClose.readers.size).toBe(0);
        expect(appendClose.appendCloses).toBe(1);
        expect(audit.writes).toBeGreaterThan(0);
        expect(appendClose.writtenBytes).toBe(Buffer.byteLength(line, "utf8"));
        expect(appendClose.flushes).toBe(doFsync ? 1 : 0);
        expect(audit).toMatchObject({ truncates: closeFails ? 1 : 0, flushes: doFsync ? 1 : 0 });
        expect(appendClose.steps).toEqual([
          "append-open",
          ...Array.from({ length: audit.writes }, () => "append-write"),
          ...(doFsync ? ["append-fsync"] : []),
          "append-close",
          ...(closeFails ? ["rollback-open", "rollback-truncate", "rollback-close"] : []),
          ...(unrestored ? ["unrestored"] : [])
        ]);
        expect(onUnrestored).toHaveBeenCalledTimes(unrestored ? 1 : 0);
        expect(appendClose.remaining).toBe(0);
        expect(appendClose.rollbackFault).toBeUndefined();
        if (closeFails) {
          expect(appendClose.thrown).toHaveLength(1);
          expect(error).toBe(appendClose.thrown[0]);
          expect(error).toMatchObject({ code: "EIO", syscall: "close" });
          expect(appendClose.bytesAtClose).toBe(bytesBefore + line);
        } else {
          expect(error).toBeUndefined();
          expect(appendClose.thrown).toEqual([]);
        }
        if (outcome === "close-truncate-failure") {
          expect(appendClose.rollbackError).toMatchObject({ code: "EIO", syscall: "ftruncate" });
          expect(error).not.toBe(appendClose.rollbackError);
        } else {
          expect(appendClose.rollbackError).toBeUndefined();
        }
        expect(readFileSync(file, "utf8")).toBe(outcome === "close-rollback" ? bytesBefore : bytesBefore + line);
      });
    }
  }
});
