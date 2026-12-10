/**
 * An erase re-hashes every event from its target onward, so it checks the chain first: a log that does not
 * verify (an edited event, a cut tail, a failed anchor) is refused with `MEV_CHAIN_UNVERIFIED`, and the log file
 * and its anchor stay exactly as they were.
 */
import { readFileSync, writeFileSync } from "node:fs";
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-erase-unv-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const eraser = { id: "dpo", source: "user" as const };

function seed(file: string, count = 6) {
  const log = createMemoryEventLog({ filePath: file });
  const events = Array.from({ length: count }, (_, index) => log.append({ kind: "claim", scope, producer, content: { text: `text-${index}` } }));
  log.close?.();
  return events;
}

function refusal(run: () => unknown): MemoryEventLogError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryEventLogError);
    return error as MemoryEventLogError;
  }
  throw new Error("the erase was not refused");
}

describe("MemoryEventLog.erase on a log that does not verify", () => {
  it("refuses a log whose event content was edited, and leaves the file and the anchor bytes unchanged", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const events = seed(file);
    const forged = readFileSync(file, "utf8").replace("text-4", "text-FORGED");
    writeFileSync(file, forged);
    const anchorBefore = readFileSync(`${file}.anchor.json`, "utf8");
    const log = createMemoryEventLog({ filePath: file });
    expect(log.loadReport()?.verification).toMatchObject({ ok: false, reason: "content_hash_mismatch" });
    const error = refusal(() => log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser }));
    expect(error.code).toBe("MEV_CHAIN_UNVERIFIED");
    expect(readFileSync(file, "utf8")).toBe(forged);
    expect(readFileSync(`${file}.anchor.json`, "utf8")).toBe(anchorBefore);
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()?.verified).toBe(false); // the forgery is still detectable
  });

  it("refuses a log cut at the tail (the anchor is ahead of the file) and keeps the stored anchor", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const events = seed(file);
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
    const cut = `${lines.slice(0, 4).join("\n")}\n`;
    writeFileSync(file, cut);
    const anchorBefore = readFileSync(`${file}.anchor.json`, "utf8");
    const log = createMemoryEventLog({ filePath: file });
    expect(log.loadReport()?.verification).toMatchObject({ ok: false, reason: "anchor_ahead" });
    expect(refusal(() => log.erase!(events[1]!.id, { reason: "gdpr", producer: eraser })).code).toBe("MEV_CHAIN_UNVERIFIED");
    expect(readFileSync(file, "utf8")).toBe(cut);
    expect(readFileSync(`${file}.anchor.json`, "utf8")).toBe(anchorBefore);
  });

  it("refuses when the log was opened with verifyOnLoad: false but the chain is broken", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const events = seed(file);
    const forged = readFileSync(file, "utf8").replace("text-4", "text-FORGED");
    writeFileSync(file, forged);
    const log = createMemoryEventLog({ filePath: file, verifyOnLoad: false });
    expect(refusal(() => log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser })).code).toBe("MEV_CHAIN_UNVERIFIED");
    expect(readFileSync(file, "utf8")).toBe(forged);
  });

  it("refuses a log opened with acknowledgeFailedVerification: the acknowledgement covers reads, not a re-hash", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const events = seed(file);
    const forged = readFileSync(file, "utf8").replace("text-4", "text-FORGED");
    writeFileSync(file, forged);
    const log = createMemoryEventLog({ filePath: file, acknowledgeFailedVerification: true });
    expect(refusal(() => log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser })).code).toBe("MEV_CHAIN_UNVERIFIED");
    expect(readFileSync(file, "utf8")).toBe(forged);
  });

  it("still erases from a log that verifies", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const events = seed(file);
    const log = createMemoryEventLog({ filePath: file });
    log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser });
    expect(createMemoryEventLog({ filePath: file }).loadReport()?.verified).toBe(true);
  });
});
