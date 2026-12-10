// A head recorded outside the log catches the two kinds of damage verifyChain() alone passes: a cut
// tail and a chain rewritten with every hash recomputed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, hashCanonical } from "@omega/memory";
import { cutLastLines, rewriteAndReseal } from "./chain-damage.ts";
import { main as drill } from "./chain-head-drill.ts";
import { chainHead, checkAgainstHead, main } from "./chain-head.ts";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

test("the head is the newest event's seq and hash", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-head-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = createMemoryEventLog({ filePath: join(dir, "e.jsonl") });
  log.append({ kind: "observe", scope, producer, content: { text: "one" } });
  const last = log.append({ kind: "observe", scope, producer, content: { text: "two" } });
  assert.deepEqual(chainHead(log), { seq: 1, eventHash: last.eventHash });
  assert.throws(() => chainHead(createMemoryEventLog()), /The log is empty/);
});

test("check that it works: verifyChain passes all three copies, the recorded head catches two", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { head, results } = await drill();
  assert.equal(head.seq, 3);
  assert.deepEqual(results, {
    "the log as it is": { verifyChain: true, againstHead: "ok: 5 events, complete up to seq 3" },
    "the last two lines cut": {
      verifyChain: true,
      againstHead: "seq 3 is missing: events were cut off the end"
    },
    "an event edited and every hash recomputed": {
      verifyChain: true,
      againstHead: "seq 3 has another hash: history was rewritten"
    }
  });
  assert.equal(log.mock.calls.length, 3);
});

test("the damaged copies stay internally consistent, so only the recorded head tells", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-head-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "e.jsonl");
  const log = createMemoryEventLog({ filePath });
  for (const text of ["one", "two", "three"]) log.append({ kind: "observe", scope, producer, content: { text } });
  const head = chainHead(log);
  cutLastLines(filePath, join(dir, "cut.jsonl"), 1);
  rewriteAndReseal(filePath, join(dir, "resealed.jsonl"), 0);
  assert.equal(createMemoryEventLog({ filePath: join(dir, "resealed.jsonl") }).verifyChain().ok, true);
  assert.equal(
    checkAgainstHead(createMemoryEventLog({ filePath: join(dir, "cut.jsonl") }), head),
    "seq 2 is missing: events were cut off the end"
  );
});

test("the page's example records a head, appends, and still checks out", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { head, verdict } = await main();
  assert.equal(head.seq, 0);
  assert.equal(verdict, "ok: 2 events, complete up to seq 0");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [verdict]);
});

test("when verification fails: each kind of damage inside the file, and the reason verifyChain gives", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-head-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "e.jsonl");
  const log = createMemoryEventLog({ filePath });
  for (const text of ["one", "two", "three", "four"]) log.append({ kind: "observe", scope, producer, content: { text } });
  const lines = readFileSync(filePath, "utf8").split("\n").filter((line) => line !== "");
  const resealed = (line: string, change: (event: Record<string, unknown>) => void) => {
    const event = JSON.parse(line) as Record<string, unknown>;
    change(event);
    delete event.eventHash;
    event.eventHash = hashCanonical(event);
    return JSON.stringify(event);
  };
  const open = (name: string, copy: readonly string[]) => {
    const path = join(dir, `${name}.jsonl`);
    writeFileSync(path, `${copy.join("\n")}\n`);
    return createMemoryEventLog({ filePath: path });
  };
  const reason = (name: string, copy: readonly string[]) => {
    const chain = open(name, copy).verifyChain();
    return [chain.reason, chain.brokenAtSeq];
  };

  assert.deepEqual(reason("edited", lines.map((line, i) => (i === 1 ? line.replace('"two"', '"TWO"') : line))),
    ["content_hash_mismatch", 1], "an event edited in place");
  assert.deepEqual(reason("relinked", lines.map((line, i) => (i === 2 ? resealed(line, (e) => { e.prevEventHash = "0".repeat(64); }) : line))),
    ["prev_hash_mismatch", 2], "an event whose link to the previous one was changed");
  assert.deepEqual(reason("removed", lines.filter((_, i) => i !== 1)), ["non_contiguous_seq", 2], "an event removed");
  const extra = resealed(lines[1]!, (e) => { e.id = "mev_extra"; e.content = { text: "extra" }; });
  assert.deepEqual(reason("inserted", [lines[0]!, lines[1]!, extra, ...lines.slice(2)]), ["non_contiguous_seq", 1], "an event inserted");
  assert.throws(() => open("duplicated", [lines[0]!, lines[1]!, ...lines.slice(1)]),
    /MemoryEvent id mev_\S+ already exists; the log is append-only\./, "a line copied twice: the log does not open");
  assert.equal(open("deduplicated", lines).verifyChain().ok, true, "with the second copy removed, the chain is whole again");
});
