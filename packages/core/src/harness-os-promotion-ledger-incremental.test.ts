// A new decision parses and verifies only what follows the part of the file that was verified before, and still finds
// every change of that part, whatever the file's size and times say.
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPromotionDecision } from "./harness-os-contracts.js";
import type * as MemoryEventLogModule from "./harness-os-memory-event-log.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";

const hashed = vi.hoisted(() => ({ count: 0 }));
vi.mock("./harness-os-memory-event-log.js", async (load) => {
  const real = await load<typeof MemoryEventLogModule>();
  const hashCanonical: typeof real.hashCanonical = (value) => {
    hashed.count += 1;
    return real.hashCanonical(value);
  };
  return { ...real, hashCanonical };
});

const NOW = "2026-10-01T00:00:00.000Z";
const clock = () => NOW;
const refusal = (id: string) =>
  createPromotionDecision({
    decision: "reject",
    subject: { kind: "tool", id },
    reason: "reason one",
    decidedAt: NOW,
  });

let dir: string;
let filePath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "promotion-incremental-"));
  filePath = join(dir, "decisions.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function filled(count: number) {
  const ledger = createPromotionLedger(clock, { filePath });
  for (let index = 0; index < count; index += 1) ledger.record(refusal(`seed-${index}`));
  return ledger;
}
const ids = (ledger: ReturnType<typeof createPromotionLedger>) =>
  ledger.list().map((entry) => entry.decision.subject.id);

describe("a decision after many others", () => {
  it("does not verify and parse the earlier ones again", () => {
    filled(200);
    const ledger = createPromotionLedger(clock, { filePath });
    hashed.count = 0;
    ledger.record(refusal("first"));
    expect(hashed.count).toBe(201); // the first one after a start verifies all of them

    const parse = vi.spyOn(JSON, "parse");
    let parsed: number;
    hashed.count = 0;
    try {
      ledger.record(refusal("second"));
      expect(ledger.size()).toBe(202);
      expect(ledger.list()).toHaveLength(202);
      parsed = parse.mock.calls.length;
    } finally {
      parse.mockRestore();
    }
    expect(hashed.count).toBe(2); // the entry before it, and its own
    expect(parsed).toBeLessThan(10);
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 202, legacyPrefix: 0 });
  });

  it.each([
    ["the first", 0],
    ["a middle", 5],
    ["the last", 9],
  ])(
    "refuses when %s earlier entry was changed in place, at the same size and times",
    (_which, at) => {
      const ledger = filled(10);
      expect(ledger.size()).toBe(10);
      ledger.record(refusal("verified"));
      const { atime, mtime, size } = statSync(filePath);
      const lines = readFileSync(filePath, "utf8").split("\n");
      lines[at] = lines[at]!.replace("reason one", "reason two");
      writeFileSync(filePath, lines.join("\n"));
      utimesSync(filePath, atime, mtime);
      expect(statSync(filePath).size).toBe(size);

      const before = readFileSync(filePath);
      expect(() => ledger.record(refusal("after"))).toThrow(/invalid.*chain/i);
      expect(readFileSync(filePath).equals(before)).toBe(true);
    },
  );

  it("lists an entry that was changed in place as it now is, and still refuses after that", () => {
    const ledger = filled(3);
    ledger.record(refusal("verified"));
    writeFileSync(filePath, readFileSync(filePath, "utf8").replace("reason one", "reason two"));
    expect(ledger.list()[0]?.decision.reason).toBe("reason two");
    expect(ledger.verifyChain()).toMatchObject({ valid: false, brokenAtSeq: 0 });
    expect(() => ledger.record(refusal("after"))).toThrow(/invalid.*chain/i);
  });

  it("refuses when an earlier entry was taken out", () => {
    const ledger = filled(5);
    const lines = readFileSync(filePath, "utf8").split("\n");
    writeFileSync(filePath, lines.filter((_, index) => index !== 2).join("\n"));
    expect(() => ledger.record(refusal("after"))).toThrow(/invalid.*chain/i);
  });

  it("refuses a bad entry that another program added", () => {
    const ledger = filled(3);
    const last = readFileSync(filePath, "utf8").trimEnd().split("\n").at(-1)!;
    appendFileSync(filePath, `${last}\n`);
    expect(() => ledger.record(refusal("after"))).toThrow(/invalid.*chain/i);
  });

  it("goes on from the end of a file that was cut back or taken away", () => {
    const ledger = filled(4);
    const two = readFileSync(filePath, "utf8").split("\n").slice(0, 2).join("\n").length + 1;
    truncateSync(filePath, two);
    expect(ids(ledger)).toEqual(["seed-0", "seed-1"]);
    ledger.record(refusal("next"));
    expect(ids(ledger)).toEqual(["seed-0", "seed-1", "next"]);
    rmSync(filePath);
    expect(ledger.size()).toBe(0);
    ledger.record(refusal("new"));
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 1, legacyPrefix: 0 });
  });

  it("takes in a last line without a newline, and what follows it", () => {
    filled(2);
    truncateSync(filePath, statSync(filePath).size - 1);
    const ledger = createPromotionLedger(clock, { filePath });
    expect(ledger.size()).toBe(2);
    ledger.record(refusal("next"));
    ledger.record(refusal("last"));
    expect(ids(ledger)).toEqual(["seed-0", "seed-1", "next", "last"]);
    expect(ledger.verifyChain()).toMatchObject({ valid: true, checkedEntries: 4 });
  });

  it("keeps older entries without a hash in front, and refuses one behind", () => {
    const old = JSON.stringify({ decision: refusal("old"), recordedAt: NOW });
    writeFileSync(filePath, `${old}\n${old}\n`);
    const ledger = filled(3);
    ledger.record(refusal("next"));
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 4, legacyPrefix: 2 });
    appendFileSync(filePath, `${old}\n`);
    expect(() => ledger.record(refusal("after"))).toThrow(/invalid.*chain/i);
  });

  it("shows what is in the file, not what a caller made of an entry it was given", () => {
    const ledger = filled(1);
    const decision = { ...refusal("mine") };
    ledger.record(decision);
    decision.reason = "changed later";
    expect(ledger.list()[1]?.decision.reason).toBe("reason one");
    expect(() => {
      (ledger.list()[1]!.decision as { reason: string }).reason = "changed later";
    }).toThrow(TypeError);
    expect(ledger.list()[1]?.decision.reason).toBe("reason one");
  });
});
