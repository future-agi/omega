/**
 * fi-security P2-b: an erase never keeps an unparseable line silently. It fails, retryably, with
 * `MEV_ERASE_UNPARSEABLE_LINE`, carrying only a count; nothing is rewritten, and once the line is removed
 * the same erase succeeds.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-erase-bad-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const eraser = { id: "dpo", source: "user" as const };
const SECRET = "SECRET-EVENT-TEXT-9031";
const FRAGMENT = `{"id":"mev_partial","content":{"text":"${SECRET}"`; // a partly written line that still carries the text

function setup(file: string) {
  const log = createMemoryEventLog({ filePath: file });
  log.append({ kind: "claim", scope, producer, content: { text: "first" } });
  const target = log.append({ kind: "claim", scope, producer, content: { text: SECRET } });
  log.append({ kind: "claim", scope, producer, content: { text: "last" } });
  return target;
}

describe("MemoryEventLog.erase with an unparseable line in the file", () => {
  it("(f) fails with a named, count-only error, never keeps the line, and leaves the log untouched", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const target = setup(file);
    appendFileSync(file, `${FRAGMENT}\n`);
    appendFileSync(file, "not json at all\n");
    const before = readFileSync(file, "utf8");
    const reopened = createMemoryEventLog({ filePath: file });
    let caught: unknown;
    try { reopened.erase!(target.id, { reason: "r", producer: eraser }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(MemoryEventLogError);
    const error = caught as MemoryEventLogError;
    expect(error.code).toBe("MEV_ERASE_UNPARSEABLE_LINE");
    expect(error.details).toEqual({ unparseableLines: 2 });
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("not json");
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(readFileSync(file, "utf8")).toBe(before); // failed closed: the erase did nothing
    expect(reopened.getEvent(target.id)?.erased).not.toBe(true);
  });

  it("(f2) once the unparseable lines are removed, the same erase succeeds and the text is gone", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const target = setup(file);
    appendFileSync(file, `${FRAGMENT}\n`);
    const reopened = createMemoryEventLog({ filePath: file });
    expect(() => reopened.erase!(target.id, { reason: "r", producer: eraser })).toThrow(MemoryEventLogError);
    const repaired = readFileSync(file, "utf8").split("\n").filter((line) => line !== FRAGMENT).join("\n");
    writeFileSync(file, repaired);
    const again = createMemoryEventLog({ filePath: file });
    again.erase!(target.id, { reason: "r", producer: eraser });
    expect(readFileSync(file, "utf8")).not.toContain(SECRET);
    expect(createMemoryEventLog({ filePath: file }).verifyChain().ok).toBe(true);
  });

  it("(f3) a blank line is not an unparseable line", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const target = setup(file);
    appendFileSync(file, "\n");
    const reopened = createMemoryEventLog({ filePath: file });
    reopened.erase!(target.id, { reason: "r", producer: eraser });
    expect(readFileSync(file, "utf8")).not.toContain(SECRET);
  });

  it("(g) the error message carries no path", async () => {
    const dir = await tmp();
    const file = path.join(dir, "log.jsonl");
    const target = setup(file);
    appendFileSync(file, "garbage\n");
    const reopened = createMemoryEventLog({ filePath: file });
    let caught: MemoryEventLogError | undefined;
    try { reopened.erase!(target.id, { reason: "r", producer: eraser }); } catch (error) { caught = error as MemoryEventLogError; }
    expect(caught?.message).not.toContain(dir);
    expect(caught?.message).not.toContain("log.jsonl");
    expect(JSON.stringify(caught?.details ?? {})).not.toContain(dir);
  });
});
