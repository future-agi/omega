/**
 * Event-log integrity defaults (known issues "no external anchor", "opening truncates a torn tail",
 * "verification does not run by itself"): a sidecar anchor of the chain head written on every append, a
 * read-only open that repairs only on the append path, and a chain + anchor check on every load.
 * Synthetic fixtures only.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, MemoryEventLogError } from "./index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-integrity-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const add = (log: ReturnType<typeof createMemoryEventLog>, text: string) =>
  log.append({ kind: "claim", scope, producer, content: { text } });
const codeOf = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as MemoryEventLogError).code; }
  return "none";
};
const anchorPath = (file: string): string => `${file}.anchor.json`;

describe("event-log anchor (default on)", () => {
  it("every append writes the chain head (sequence + hash) to a sidecar anchor file", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "one");
    const second = add(log, "two");
    expect(existsSync(anchorPath(file))).toBe(true);
    expect(JSON.parse(readFileSync(anchorPath(file), "utf8"))).toMatchObject({ seq: second.seq, hash: second.eventHash });
  });

  it("a cut at the end of the file is detected against the anchor", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "one"); add(log, "two"); add(log, "three");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    writeFileSync(file, `${lines.slice(0, 2).join("\n")}\n`); // drop the last event cleanly
    const reopened = createMemoryEventLog({ filePath: file, acknowledgeFailedVerification: true } as never);
    expect(reopened.verifyChain().ok).toBe(false);
    expect(reopened.loadReport()).toMatchObject({ verified: false });
  });

  it("a chain recomputed by a file writer is detected: its head differs from the anchor", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "one"); add(log, "two");
    const forgedFile = path.join(await tmp(), "forged.jsonl");
    const forged = createMemoryEventLog({ filePath: forgedFile });
    add(forged, "one"); add(forged, "TWO, rewritten");
    writeFileSync(file, readFileSync(forgedFile, "utf8")); // a perfectly valid chain, but not the anchored one
    const reopened = createMemoryEventLog({ filePath: file, acknowledgeFailedVerification: true } as never);
    expect(reopened.verifyChain().ok).toBe(false);
    expect(reopened.loadReport()).toMatchObject({ verified: false });
  });

  it("an optional anchor sink callback receives each new head", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const seen: unknown[] = [];
    const log = createMemoryEventLog({ filePath: file, anchorSink: (anchor: unknown) => { seen.push(anchor); } } as never);
    const first = add(log, "one");
    expect(seen).toEqual([expect.objectContaining({ seq: first.seq, hash: first.eventHash })]);
  });
});

describe("event-log open is read-only by default", () => {
  it("opening leaves a torn tail on disk and reports it; the append path repairs it and returns the repair in the report", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    add(createMemoryEventLog({ filePath: file }), "kept");
    appendFileSync(file, '{"protocol":"omega-memory-event/v0","id":"half-writ');
    const damaged = readFileSync(file, "utf8");
    const log = createMemoryEventLog({ filePath: file });
    expect(readFileSync(file, "utf8")).toBe(damaged); // opening wrote nothing
    expect(log.loadReport()).toMatchObject({ truncatedTornTail: false, quarantined: [expect.objectContaining({ code: "torn_trailing" })] });
    add(log, "after");
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
    const report = log.loadReport() as unknown as { truncatedTornTail: boolean; repairs?: unknown[] };
    expect(report.truncatedTornTail).toBe(true);
    expect(report.repairs).toHaveLength(1);
    expect(createMemoryEventLog({ filePath: file }).list().map((e) => e.content?.text)).toEqual(["kept", "after"]);
  });
});

describe("event-log verification on load (default on)", () => {
  it("a clean log loads verified: true, with the chain and anchor results in the report", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "one");
    expect(createMemoryEventLog({ filePath: file }).loadReport()).toMatchObject({ verified: true });
  });

  it("an edited event makes the load report verified: false, and appends refuse until acknowledged", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "one"); add(log, "two");
    writeFileSync(file, readFileSync(file, "utf8").replace('"one"', '"ONE"'));
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()).toMatchObject({ verified: false });
    expect(codeOf(() => add(reopened, "three"))).toBe("MEV_CHAIN_UNVERIFIED");
    const acknowledged = createMemoryEventLog({ filePath: file, acknowledgeFailedVerification: true } as never);
    expect(codeOf(() => add(acknowledged, "three"))).not.toBe("MEV_CHAIN_UNVERIFIED");
  });
});
