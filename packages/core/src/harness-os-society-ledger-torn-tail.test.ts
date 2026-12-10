import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSocietyScheduler } from "./harness-os-society-scheduler.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";
import { loadDurableSociety, readSocietyLedger } from "./harness-os/runtime/society-persistence.js";

const roots: string[] = [];
const societyId = "soc-tail";
const nowIso = () => "2026-10-31T00:00:00.000Z";
const torn = '{"kind":"message","id":"interrupted"';
const message = (summary: string) => ({ sender: { id: "reviewer" }, summary });

function scratchPaths() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-society-ledger-tail-"));
  roots.push(root);
  return { ledgerPath: path.join(root, "society.jsonl"), snapshotPath: path.join(root, "society.json") };
}

const open = (paths: ReturnType<typeof scratchPaths>) => loadDurableSociety({ societyId, nowIso, ...paths });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("society audit ledger append boundaries", () => {
  it.each([false, true])("keeps an acknowledged event after a torn tail (reopen=%s)", (reopen) => {
    const paths = scratchPaths();
    const original = open(paths);
    const seed = original.recordMessage(message("seed"));
    appendFileSync(paths.ledgerPath, torn);
    const before = readFileSync(paths.ledgerPath, "utf8");
    const society = reopen ? open(paths) : original;
    const writes: string[] = [];
    const accepted = runWithPersistenceSyncIoForTest({
      writeSync(fd, data, offset, length) {
        writes.push(data.subarray(offset, offset + length).toString("utf8"));
        return writeSync(fd, data, offset, length);
      }
    }, () => society.recordMessage(message("accepted")));

    // Inspect the audit file, not just the independently persisted live snapshot.
    // This survival assertion is red on RC1: the accepted event is glued to the fragment.
    expect(readSocietyLedger(paths.ledgerPath)).toEqual([seed, accepted]);
    expect(open(paths).getLedger()).toEqual([seed, accepted]);
    const appended = `\n${JSON.stringify(accepted)}\n`;
    expect(readFileSync(paths.ledgerPath, "utf8")).toBe(before + appended);
    expect(writes[0]).toBe(appended);
    expect(writes).toHaveLength(2); // one combined ledger append, then the existing snapshot write
  });

  it("writes RC1-identical bytes for a new file and a newline-terminated file", () => {
    const paths = scratchPaths();
    const society = open(paths);
    const seed = society.recordMessage(message("seed"));
    const seedLine = `${JSON.stringify(seed)}\n`;
    expect(readFileSync(paths.ledgerPath, "utf8")).toBe(seedLine);
    const accepted = society.recordMessage(message("accepted"));
    expect(readFileSync(paths.ledgerPath, "utf8")).toBe(seedLine + `${JSON.stringify(accepted)}\n`);
  });

  it("leaves the ledger and snapshot unchanged on reload without an append", () => {
    const paths = scratchPaths();
    const seed = open(paths).recordMessage(message("seed"));
    appendFileSync(paths.ledgerPath, torn);
    const ledgerBefore = readFileSync(paths.ledgerPath);
    const snapshotBefore = readFileSync(paths.snapshotPath);
    expect(open(paths).getLedger()).toEqual([seed]);
    expect(readSocietyLedger(paths.ledgerPath)).toEqual([seed]);
    expect(readFileSync(paths.ledgerPath)).toEqual(ledgerBefore);
    expect(readFileSync(paths.snapshotPath)).toEqual(snapshotBefore);
  });

  it("preserves a complete final event missing only its newline", () => {
    const paths = scratchPaths();
    const seedSociety = createSocietyScheduler({ societyId, nowIso });
    const seed = seedSociety.recordMessage(message("seed"));
    const before = JSON.stringify(seed);
    writeFileSync(paths.ledgerPath, before);
    writeFileSync(paths.snapshotPath, JSON.stringify(seedSociety.snapshot()));
    const society = open(paths);
    expect(readSocietyLedger(paths.ledgerPath)).toEqual([seed]);
    expect(readFileSync(paths.ledgerPath, "utf8")).toBe(before);
    const accepted = society.recordMessage(message("accepted"));
    expect(readSocietyLedger(paths.ledgerPath)).toEqual([seed, accepted]);
  });
});
