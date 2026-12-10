/**
 * A line a load quarantines as `invalid_event` (valid JSON, but not an event) can still carry the erased text.
 * An erase refuses such a line like any other line it cannot read, and never writes one event id twice.
 */
import { appendFileSync, readFileSync } from "node:fs";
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-erase-inv-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const eraser = { id: "dpo", source: "user" as const };
const SECRET = "SECRET-EVENT-TEXT-7781";

function setup(file: string) {
  const log = createMemoryEventLog({ filePath: file });
  log.append({ kind: "claim", scope, producer, content: { text: "first" } });
  const target = log.append({ kind: "claim", scope, producer, content: { text: SECRET } });
  log.append({ kind: "claim", scope, producer, content: { text: "last" } });
  log.close?.();
  return target;
}

function refused(run: () => unknown): MemoryEventLogError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryEventLogError);
    return error as MemoryEventLogError;
  }
  throw new Error("the erase was not refused");
}

describe("MemoryEventLog.erase with a line that loads as invalid_event", () => {
  it("refuses a valid-JSON line that has an id but is not an event, and keeps the file as it was", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const target = setup(file);
    appendFileSync(file, `${JSON.stringify({ id: "mev_x", content: { text: SECRET } })}\n`);
    const before = readFileSync(file, "utf8");
    const log = createMemoryEventLog({ filePath: file });
    expect(log.loadReport()?.quarantined).toHaveLength(1);
    const error = refused(() => log.erase!(target.id, { reason: "gdpr", producer: eraser }));
    expect(error.code).toBe("MEV_ERASE_UNPARSEABLE_LINE");
    expect(error.details).toEqual({ unparseableLines: 1 });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("refuses a line from a newer writer (an unknown kind) that copies the target's text", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const target = setup(file);
    const event = JSON.parse(readFileSync(file, "utf8").split("\n")[1]!) as Record<string, unknown>;
    appendFileSync(file, `${JSON.stringify({ ...event, id: "mev_new", seq: 9, kind: "from-the-future" })}\n`);
    const log = createMemoryEventLog({ filePath: file });
    expect(refused(() => log.erase!(target.id, { reason: "gdpr", producer: eraser })).code).toBe("MEV_ERASE_UNPARSEABLE_LINE");
  });

  it("refuses a quarantined line that reuses the target's id, so the id is never written twice", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const target = setup(file);
    appendFileSync(file, `${JSON.stringify({ id: target.id, content: { text: SECRET } })}\n`);
    const before = readFileSync(file, "utf8");
    const log = createMemoryEventLog({ filePath: file });
    expect(refused(() => log.erase!(target.id, { reason: "gdpr", producer: eraser })).code).toBe("MEV_ERASE_UNPARSEABLE_LINE");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("erases normally once the invalid line is removed, and the log reopens", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const target = setup(file);
    const log = createMemoryEventLog({ filePath: file });
    log.erase!(target.id, { reason: "gdpr", producer: eraser });
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()?.verified).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain(SECRET);
  });
});
