/** An event log in a directory that is a link is read and verified as in 1.9.0; an append there stays refused. A directory that takes the place of the opened one is not read. */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { StoreDirectoryPin } from "../store-file-write.js";
import { hydrateMemoryLog } from "./persistence.js";
import { createMemoryEventLog, repairMemoryEventLog, type MemoryEventLog } from "./index.js";

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const add = (log: MemoryEventLog, text: string) =>
  log.append({
    kind: "claim",
    scope,
    producer: { id: "w", source: "learning" },
    content: { text },
  });
const open = (filePath: string): MemoryEventLog =>
  createMemoryEventLog({ filePath, vectorCache: false });

let dir: string;
let real: string;
let link: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-linked-log-")));
  [real, link] = [path.join(dir, "real"), path.join(dir, "link")];
  mkdirSync(real);
  symlinkSync(real, link);
  const log = open(path.join(real, "events.jsonl"));
  add(log, "one");
  add(log, "two");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("an event log in a directory that is a link", () => {
  it("is opened and verified", () => {
    const file = path.join(link, "events.jsonl");
    expect(open(file).list()).toHaveLength(2);
    expect(repairMemoryEventLog({ filePath: file, dryRun: true })).toMatchObject({
      status: "healthy",
      before: { ok: true, checkedEvents: 2 },
    });
    expect(repairMemoryEventLog({ filePath: file })).toMatchObject({ status: "healthy" });
  });

  it("still takes no event", () => {
    const log = open(path.join(link, "events.jsonl"));
    const before = readFileSync(path.join(real, "events.jsonl"), "utf8");
    expect(() => add(log, "three")).toThrowError(
      expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED", reason: "parent_is_symlink" }),
    );
    expect(readFileSync(path.join(real, "events.jsonl"), "utf8")).toBe(before);
  });

  it("a directory exchanged for a link, and a link pointed elsewhere, are not read", () => {
    const other = path.join(dir, "other");
    mkdirSync(other);
    add(open(path.join(other, "events.jsonl")), "another store");
    const read = (directory: string, pin: StoreDirectoryPin): number => {
      let events = 0;
      hydrateMemoryLog(
        path.join(directory, "events.jsonl"),
        false,
        () => {
          events += 1;
        },
        () => events,
        true,
        pin,
      );
      return events;
    };
    const [plain, linked] = [new StoreDirectoryPin(real), new StoreDirectoryPin(link)];
    expect([read(real, plain), read(link, linked)]).toEqual([2, 2]);
    rmSync(link);
    symlinkSync(other, link);
    expect(() => read(link, linked)).toThrowError(
      expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED", reason: "outside_store_root" }),
    );
    renameSync(real, path.join(dir, "moved"));
    for (const target of [other, path.join(dir, "moved")]) {
      symlinkSync(target, real);
      expect(() => read(real, plain)).toThrowError(
        expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED", reason: "parent_is_symlink" }),
      );
      rmSync(real);
    }
  });
});
