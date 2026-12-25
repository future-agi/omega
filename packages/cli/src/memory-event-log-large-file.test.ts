// A memory event log can be larger than the memory a command may use, so no command takes it into memory as one text.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemorySqliteEventStore,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

const readWhole = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      readWhole.push(String(args[0]));
      return actual.readFileSync(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a memory event log is never read whole", () => {
  it.each([
    ["verify", ["verify"]],
    ["verify --store", ["verify", "--store"]],
    ["repair --store", ["repair", "--dry-run", "--store"]],
    ["repair --store, in a database", ["repair", "--dry-run", "--store"], "events.sqlite"],
  ])("omega memory event-log %s", async (_name, args, fileName = "events.jsonl") => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-evlog-whole-"));
    dirs.push(dir);
    const file = path.join(dir, fileName);
    const eventStore = file.endsWith(".sqlite")
      ? createMemorySqliteEventStore({ databasePath: file })
      : undefined;
    const log = createMemoryEventLog(
      eventStore !== undefined
        ? { eventStore }
        : { filePath: file, fsync: false, vectorCache: false },
    );
    for (const text of ["one", "two"])
      log.append({
        kind: "observe",
        scope: createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" }),
        producer: { id: "desk", source: "user" },
        content: { text },
      });
    log.close?.();
    readWhole.length = 0;
    let out = "";
    const stdout = {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    };
    const code = await memoryCommand(["event-log", ...args, file], {
      stdout,
      stderr: stdout,
      stdin: (async function* () {})(),
    });
    expect(out).toContain("over 2 event(s)");
    expect(code).toBe(0);
    expect(readWhole).not.toContain(file);
  });
});
