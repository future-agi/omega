/**
 * R6, R5-P3-c: the managed service log (service/store.ts) refuses an append to a log that is not a regular file or has more than one
 * name (a hard link to a file outside the store directory); the event log's JSONL append (persistence.ts `persistEvent`) did not: it
 * appended through the second name and changed that file's mode to 0600. Both now refuse, before any byte or mode changes.
 * Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

async function fixture() {
  const top = await mkdtemp(path.join(tmpdir(), "omega-r6-p3-evlog-link-"));
  dirs.push(top);
  const root = path.join(top, "root"), outside = path.join(top, "outside");
  mkdirSync(root); mkdirSync(outside);
  return { root, outside, file: path.join(root, "events.jsonl") };
}

describe("R6 R5-P3-c: the event log append refuses a log with more than one name", () => {
  it("a hard-linked event log (nlink 2) makes the append throw; the other name keeps its bytes and its mode", async () => {
    const at = await fixture();
    const other = path.join(at.outside, "other.jsonl");
    writeFileSync(other, "", { mode: 0o644 });
    linkSync(other, at.file);
    expect(statSync(at.file).nlink).toBe(2);
    const log = createMemoryEventLog({ filePath: at.file });
    let failure: unknown;
    try { add(log, "Ana waters the ferns ERASURE_CANARY_81"); } catch (error) { failure = error; }
    expect(readFileSync(other, "utf8"), "nothing was appended through the second name").toBe("");
    expect(statSync(other).mode & 0o777, "the second name's mode is unchanged").toBe(0o644);
    expect(failure, "the append is refused").toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain(at.root);
    expect(String((failure as Error).message)).not.toContain(at.outside);
  });

  it("CONTROL a log with one name still appends and is private", async () => {
    const at = await fixture();
    const log = createMemoryEventLog({ filePath: at.file });
    add(log, "Ana waters the ferns ERASURE_CANARY_82");
    expect(readFileSync(at.file, "utf8")).toContain("ERASURE_CANARY_82");
    expect(statSync(at.file).nlink).toBe(1);
    expect(statSync(at.file).mode & 0o777).toBe(0o600);
  });
});
