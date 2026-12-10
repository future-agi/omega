import {
  chmodSync, closeSync, constants, mkdtempSync, openSync, readFileSync, rmSync, writeSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSocietyScheduler } from "./harness-os-society-scheduler.js";
import { appendJsonlSync, runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";
import { loadDurableSociety, readSocietyLedger } from "./harness-os/runtime/society-persistence.js";

const roots: string[] = [];
const societyId = "soc-append-compat";
const nowIso = () => "2026-10-31T00:00:00.000Z";
const message = (summary: string) => ({ sender: { id: "reviewer" }, summary });
const writeOnlySkipReason = process.platform === "win32"
  ? "Windows does not enforce POSIX mode 0200 read denial"
  : process.geteuid?.() === 0 ? "root bypasses mode 0200 read denial" : undefined;

function scratchPaths() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-society-append-compat-"));
  roots.push(root);
  return { ledgerPath: path.join(root, "society.jsonl"), snapshotPath: path.join(root, "society.json") };
}

const open = (paths: ReturnType<typeof scratchPaths>) => loadDurableSociety({ societyId, nowIso, ...paths });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("society ledger append compatibility", () => {
  it.skipIf(writeOnlySkipReason !== undefined)(
    `accepts recordMessage with a clean write-only ledger${writeOnlySkipReason ? ` [skip: ${writeOnlySkipReason}]` : ""}`,
    () => {
      const paths = scratchPaths();
      const seed = open(paths).recordMessage(message("seed"));
      const before = readFileSync(paths.ledgerPath, "utf8");
      expect(before).toBe(`${JSON.stringify(seed)}\n`);
      expect(JSON.parse(readFileSync(paths.snapshotPath, "utf8"))).toBeDefined();
      chmodSync(paths.ledgerPath, 0o200);
      let accepted: ReturnType<ReturnType<typeof open>["recordMessage"]> | undefined;
      try {
        expect(() => readFileSync(paths.ledgerPath)).toThrow(); // Confirm real read denial, not a mock.
        const society = open(paths); // Recovery reads the still-readable snapshot, not the ledger.
        expect(society.getLedger()).toEqual([seed]);
        // Red on the rejected head: the tail probe throws EACCES before the RC1 append path.
        expect(() => { accepted = society.recordMessage(message("accepted")); }).not.toThrow();
        expect(open(paths).getLedger()).toEqual([seed, accepted]);
      } finally {
        chmodSync(paths.ledgerPath, 0o600);
      }
      expect(accepted).toBeDefined();
      expect(readFileSync(paths.ledgerPath, "utf8")).toBe(before + `${JSON.stringify(accepted)}\n`);
      expect(readSocietyLedger(paths.ledgerPath)).toEqual([seed, accepted]);
    }
  );

  it.each(["store", "RC1 append control"] as const)(
    "preserves another writer's ordered bytes across a split append (%s)",
    (mode) => {
      const paths = scratchPaths();
      const society = open(paths);
      const seed = society.recordMessage(message("seed"));
      const seedBytes = readFileSync(paths.ledgerPath);
      const other = createSocietyScheduler({ societyId, nowIso, snapshot: society.snapshot() })
        .recordMessage(message("in-flight other writer"));
      const otherLine = Buffer.from(`${JSON.stringify(other)}\n`);
      const split = otherLine.indexOf("in-flight") + 3; // Pause inside the summary string.
      expect(split).toBeGreaterThan(3);
      const firstHalf = otherLine.subarray(0, split);
      const secondHalf = otherLine.subarray(split);
      const writer = openSync(paths.ledgerPath, constants.O_APPEND | constants.O_WRONLY);
      try {
        expect(writeSync(writer, firstHalf, 0, firstHalf.length)).toBe(firstHalf.length);
        const before = readFileSync(paths.ledgerPath);
        expect(before).toEqual(Buffer.concat([seedBytes, firstHalf]));
        const writes: Buffer[] = [];
        const accepted = runWithPersistenceSyncIoForTest({
          openSync(filePath, flags, fileMode) {
            if (filePath === paths.ledgerPath) {
              expect(flags & constants.O_TRUNC).toBe(0);
              expect(flags & (constants.O_APPEND | constants.O_WRONLY))
                .toBe(constants.O_APPEND | constants.O_WRONLY);
            }
            return openSync(filePath, flags, fileMode);
          },
          writeSync(fd, data, offset, length) {
            writes.push(Buffer.from(data.subarray(offset, offset + length)));
            return writeSync(fd, data, offset, length);
          },
          ftruncateSync() { throw new Error("append must not truncate existing bytes"); }
        }, () => {
          if (mode === "store") return society.recordMessage(message("accepted"));
          const event = createSocietyScheduler({ societyId, nowIso, snapshot: society.snapshot() })
            .recordMessage(message("accepted"));
          // The explicit opt-out retains RC1's exact append path, without a tail probe (separation is the default).
          appendJsonlSync(paths.ledgerPath, event, { separateUnterminatedTail: false });
          return event;
        });
        const ownLine = Buffer.from(`${JSON.stringify(accepted)}\n`);
        const ownAppend = mode === "store" ? Buffer.concat([Buffer.from("\n"), ownLine]) : ownLine;
        expect(writes[0]).toEqual(ownAppend);
        expect(writes).toHaveLength(mode === "store" ? 2 : 1); // Store also writes its snapshot.
        expect(readFileSync(paths.ledgerPath)).toEqual(Buffer.concat([before, ownAppend]));
        expect(writeSync(writer, secondHalf, 0, secondHalf.length)).toBe(secondHalf.length);
        const after = readFileSync(paths.ledgerPath);
        expect(after).toEqual(Buffer.concat([before, ownAppend, secondHalf]));
        expect(after.subarray(0, before.length)).toEqual(before);
        expect(after.subarray(before.length, before.length + ownAppend.length)).toEqual(ownAppend);
        expect(Buffer.concat([
          after.subarray(seedBytes.length, before.length),
          after.subarray(before.length + ownAppend.length)
        ])).toEqual(otherLine); // Every byte from the interrupted writer remains in order.
        // Neither path serializes the other writer's fragments into a valid JSON record.
        // RC1 also loses the store event on replay; the boundary preserves that event only.
        expect(readSocietyLedger(paths.ledgerPath)).toEqual(mode === "store" ? [seed, accepted] : [seed]);
      } finally {
        closeSync(writer);
      }
    }
  );
});
