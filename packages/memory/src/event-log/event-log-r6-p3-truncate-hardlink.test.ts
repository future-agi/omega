/**
 * R6, R5-P3 follow-up 2: the append path's torn-tail recovery (`repairTornTail`) cuts the log through a descriptor opened O_NOFOLLOW,
 * but it did not look at the link count: a log hard-linked to a file outside the store directory had that file cut too (one inode).
 * The cut now refuses a descriptor with more than one name, before `ftruncate`, and the other name keeps its bytes.
 * Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { appendFileSync, linkSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./index.js";

const dirs: string[] = [];
afterEach(async () => { while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true }); });

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const add = (log: ReturnType<typeof createMemoryEventLog>, text: string) => log.append({ kind: "claim", scope, producer, content: { text } });

async function tornLog() {
  const top = await mkdtemp(path.join(tmpdir(), "omega-r6-p3-evlog-trunc-"));
  dirs.push(top);
  const root = path.join(top, "root"), outside = path.join(top, "outside");
  mkdirSync(root); mkdirSync(outside);
  const file = path.join(root, "events.jsonl");
  add(createMemoryEventLog({ filePath: file }), "Ana's kept claim ERASURE_CANARY_96");
  appendFileSync(file, '{"protocol":"omega-memory-event/v0","id":"half-writ'); // a torn trailing fragment
  return { root, outside, file };
}

describe("R6 R5-P3 follow-up 2: the torn-tail cut refuses a hard-linked log", () => {
  it("a hard-linked log (nlink 2) is not cut: the other name's bytes are unchanged and the append throws", async () => {
    const at = await tornLog();
    const other = path.join(at.outside, "other.jsonl");
    linkSync(at.file, other);
    expect(statSync(other).nlink).toBe(2);
    const held = readFileSync(other);
    const log = createMemoryEventLog({ filePath: at.file });
    let failure: unknown;
    try { add(log, "Ana's next claim ERASURE_CANARY_97"); } catch (error) { failure = error; }
    expect(readFileSync(other).equals(held), "the other name's bytes are unchanged").toBe(true);
    expect(failure, "the append is refused").toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain(at.root);
    expect(String((failure as Error).message)).not.toContain(at.outside);
  });

  it("CONTROL a log with one name has its torn tail cut and the append lands", async () => {
    const at = await tornLog();
    const log = createMemoryEventLog({ filePath: at.file });
    add(log, "Ana's next claim ERASURE_CANARY_98");
    const text = readFileSync(at.file, "utf8");
    expect(text).not.toContain("half-writ");
    expect(text).toContain("ERASURE_CANARY_98");
  });
});
