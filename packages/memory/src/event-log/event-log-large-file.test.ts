// An event log grows without a bound, and JavaScript has no text above about 512 MB: a log that was read as one text
// opened for months and then never again. It is read, rewritten and repaired in pieces now. These tests hold every
// single read and write against the size of a piece, and compare the answers for damaged files with those of a reader
// that takes the file as one text.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEventStore } from "./index.js";

const io = vi.hoisted(() => ({
  largest: 0,
  read: 0,
  writesUntilFull: Number.POSITIVE_INFINITY,
  atNewFile: undefined as (() => void) | undefined,
  atRead: undefined as ((from: number) => void) | undefined,
  atWrite: undefined as ((written: string) => void) | undefined,
  atCopy: undefined as ((copy: string) => void) | undefined,
  openFails: undefined as string | undefined,
  heapTaken: 0,
  newSpace: 32 * 1024 * 1024, // in Node 22
  longestText: undefined as number | undefined,
}));
vi.mock("node:buffer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:buffer")>();
  const constants = Object.create(actual.constants, {
    MAX_STRING_LENGTH: { get: () => io.longestText ?? actual.constants.MAX_STRING_LENGTH },
  }) as typeof actual.constants;
  return { ...actual, constants };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const seen = (bytes: number): void => {
    io.largest = Math.max(io.largest, bytes);
  };
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (io.openFails !== undefined)
        throw Object.assign(new Error(`${io.openFails}: ${String(args[0])}`), {
          code: io.openFails,
          syscall: "open",
        });
      if (typeof args[1] === "number" && (args[1] & actual.constants.O_EXCL) !== 0)
        io.atNewFile?.();
      return actual.openSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>) => {
      actual.copyFileSync(...args);
      io.atCopy?.(String(args[1]));
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const read = actual.readFileSync(...args);
      seen(read.length);
      return read;
    },
    readSync: (...args: unknown[]) => {
      const read = (actual.readSync as (...given: unknown[]) => number)(...args);
      seen(read);
      io.read += read;
      io.atRead?.(Number(args[4]));
      return read;
    },
    writeSync: (...args: unknown[]) => {
      io.atWrite?.(Buffer.from(args[1] as Uint8Array).toString("utf8"));
      io.writesUntilFull -= 1;
      if (io.writesUntilFull < 0)
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
          syscall: "write",
        });
      const written = (actual.writeSync as (...given: unknown[]) => number)(...args);
      seen(written);
      return written;
    },
  };
});
vi.mock("node:v8", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:v8")>();
  return {
    ...actual,
    getHeapStatistics: () => ({
      ...actual.getHeapStatistics(),
      total_heap_size: io.heapTaken,
      heap_size_limit: 1000 * 1024 * 1024,
    }),
    getHeapSpaceStatistics: () =>
      actual
        .getHeapSpaceStatistics()
        .map((space) =>
          space.space_name === "new_space" ? { ...space, space_size: io.newSpace } : space,
        ),
  };
});

const { createMemoryScopeRef } = await import("../contracts.js");
const { createMemoryEventLog, createMemoryVectorJsonlStore, repairMemoryEventLog } = await import(
  "./index.js"
);
const { tryReviveEvent } = await import("./persistence.js");

const PIECE = 1024 * 1024;
const dirs: string[] = [];
const { versions } = process;
/** Omega on another Node: they do not count the length of a text alike. */
const onNode = (node: string): void => {
  Object.defineProperty(process, "versions", { value: { ...versions, node }, configurable: true });
};
afterEach(() => {
  Object.defineProperty(process, "versions", { value: versions, configurable: true });
  Object.assign(io, {
    largest: 0,
    read: 0,
    writesUntilFull: Number.POSITIVE_INFINITY,
    atNewFile: undefined,
    atRead: undefined,
    atWrite: undefined,
    atCopy: undefined,
    longestText: undefined,
    openFails: undefined,
    heapTaken: 0,
    newSpace: 32 * 1024 * 1024,
  });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function folder(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-event-log-large-"));
  dirs.push(dir);
  return dir;
}

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const asked = { producer: { id: "admin", source: "user" as const }, reason: "asked to" };
type Log = ReturnType<typeof createMemoryEventLog>;
const add = (log: Log, id: string, text: string) =>
  log.append({ id, kind: "claim", scope, producer, content: { text } });
const open = (filePath: string, more = {}) =>
  createMemoryEventLog({ filePath, vectorCache: false, fsync: false, ...more });

/** A log of more than four pieces, in lines of about a third of one. */
function largeLog(): { file: string; dir: string } {
  const dir = folder(),
    file = path.join(dir, "events.jsonl"),
    log = open(file);
  for (let index = 0; index < 14; index += 1)
    add(log, `e${index}`, `note ${index} ${"wörter 漢字 🙂 ".repeat(15_000)}`);
  expect(readFileSync(file).length).toBeGreaterThan(4 * PIECE);
  io.largest = 0;
  return { dir, file };
}

describe("an event log larger than one piece is never whole in memory", () => {
  it("opens, and its cut last line is repaired by the next append", () => {
    const { file } = largeLog();
    const whole = open(file).loadReport();
    expect(whole).toMatchObject({
      loadedEvents: 14,
      totalLines: 14,
      verified: true,
      anchor: "ok",
      quarantined: [],
    });
    appendFileSync(file, '{"protocol":"omega-memory-event/v0","id":"half 漢'.slice(0, -1));
    const log = open(file);
    add(log, "after", "the next one");
    expect(log.loadReport()).toMatchObject({
      truncatedTornTail: true,
      repairs: [{ kind: "torn_tail_truncated", line: 15 }],
    });
    expect(io.largest).toBeLessThanOrEqual(PIECE);
    expect(open(file).loadReport()).toMatchObject({
      loadedEvents: 15,
      verified: true,
      quarantined: [],
    });
  });

  it("is erased from, and every other line stays as it was", () => {
    const { file } = largeLog();
    const before = readFileSync(file, "utf8").split("\n");
    io.largest = 0;
    open(file).erase!("e12", asked);
    expect(io.largest).toBeLessThan(2 * PIECE);
    const after = readFileSync(file, "utf8").split("\n");
    expect(after.slice(0, 12)).toEqual(before.slice(0, 12));
    expect(after.length).toBe(before.length + 1);
    expect(after.join("\n")).not.toContain("note 12");
    expect(open(file).loadReport()).toMatchObject({
      loadedEvents: 15,
      verified: true,
      anchor: "ok",
    });
  });

  it("is repaired from a copy that holds every byte", () => {
    const { dir, file } = largeLog();
    const lines = readFileSync(file, "utf8").split("\n");
    lines[11] = lines[11]!.replace("note 11", "note 99");
    writeFileSync(file, lines.join("\n"));
    const damaged = readFileSync(file);
    io.largest = 0;
    const result = repairMemoryEventLog({ filePath: file, fsync: false });
    expect(io.largest).toBeLessThan(2 * PIECE);
    expect(result).toMatchObject({
      status: "repaired",
      keptThroughSeq: 10,
      dropped: { events: 3 },
    });
    expect(readFileSync(result.backupPath!).equals(damaged)).toBe(true);
    const kept = readFileSync(file);
    expect(kept.equals(damaged.subarray(0, kept.length))).toBe(true);
    const record = JSON.parse(
      readFileSync(path.join(dir, "events.jsonl.repairs.jsonl"), "utf8"),
    ) as { droppedBytes: number };
    expect(record.droppedBytes).toBe(damaged.length - kept.length);
  });

  it("keeps its vector cache", () => {
    const file = path.join(folder(), "vectors.jsonl");
    const store = createMemoryVectorJsonlStore({ filePath: file });
    for (let index = 0; index < 60; index += 1)
      store.put(
        `k${index}`,
        Array.from({ length: 4_000 }, (_, at) => Math.sin(index + at)),
      );
    expect(readFileSync(file).length).toBeGreaterThan(4 * PIECE);
    io.largest = 0;
    expect(createMemoryVectorJsonlStore({ filePath: file }).size).toBe(60);
    expect(io.largest).toBeLessThanOrEqual(PIECE);
  });
});

const CHANGED =
  "The memory event log changed while it was read for an erase. The log was left as it was. Open it again, then retry the erase.";
describe("a rewrite that is stopped loses nothing", () => {
  it.each([0, 1, 2, 3])("the disk is full at write %i of an erase", (writes) => {
    const { dir, file } = largeLog();
    const before = readFileSync(file),
      names = readdirSync(dir).sort();
    const log = open(file);
    io.writesUntilFull = writes;
    expect(() => log.erase!("e5", asked)).toThrow(
      "The memory event log file could not be replaced (ENOSPC). The file was left as it was.",
    );
    io.writesUntilFull = Number.POSITIVE_INFINITY;
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(names);
    expect(open(file).loadReport()).toMatchObject({
      loadedEvents: 14,
      verified: true,
      anchor: "ok",
    });
  });

  it.each([
    ["after the erase read it", undefined],
    ["when the copy is complete", "omega:erasure-anchor"],
    ["while the erase writes its anchor", '"previous":'],
  ])("another process adds an event to the log %s", (_when, at) => {
    const { dir, file } = largeLog();
    const names = readdirSync(dir).sort(),
      log = open(file);
    const anchor = (): string => readFileSync(`${file}.anchor.json`, "utf8");
    let theirs = "";
    const addElsewhere = (): void => {
      Object.assign(io, { atNewFile: undefined, atWrite: undefined });
      add(open(file), "theirs", "of the other process");
      theirs = anchor();
    };
    if (at !== undefined)
      io.atWrite = (written) => {
        if (written.includes(at)) addElsewhere();
      };
    else io.atNewFile = addElsewhere;
    expect(() => log.erase!("e5", asked)).toThrow(CHANGED);
    // The anchor of the other process stays too, unless this one was being written already.
    if (at !== '"previous":') expect(anchor()).toBe(theirs);
    expect(readdirSync(dir).sort()).toEqual(names);
    const after = open(file);
    expect(after.loadReport()).toMatchObject({ loadedEvents: 15, verified: true, anchor: "ok" });
    expect(after.getEvent("theirs")).toBeDefined();
    expect(after.getEvent("e5")!.erased).toBeUndefined();
    after.erase!("e5", asked);
    expect(open(file).loadReport()).toMatchObject({ loadedEvents: 16, verified: true });
  });

  it("another process added an event before the erase, and the log has no anchor that tells", () => {
    const { file } = largeLog(),
      log = open(file, { anchor: false });
    add(open(file, { anchor: false }), "theirs", "of the other process");
    const before = readFileSync(file);
    expect(() => log.erase!("e5", asked)).toThrow(CHANGED);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("another process adds half a line while an erase copies the log", () => {
    const { dir, file } = largeLog();
    const before = readFileSync(file),
      names = readdirSync(dir).sort(),
      log = open(file);
    io.atNewFile = () => {
      io.atNewFile = undefined;
      appendFileSync(file, "half");
    };
    expect(() => log.erase!("e5", asked)).toThrow(CHANGED);
    expect(readFileSync(file).equals(Buffer.concat([before, Buffer.from("half")]))).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(names);
  });
});

/** Spoil event 11 of a log of {@link largeLog}. Returns the bytes of the file then. */
function spoil(file: string): Buffer {
  const lines = readFileSync(file, "utf8").split("\n");
  lines[11] = lines[11]!.replace("note 11", "note 99");
  writeFileSync(file, lines.join("\n"));
  return readFileSync(file);
}

describe("a repair", () => {
  it("does not keep the contents, so it needs less memory than an open", () => {
    const { file } = largeLog();
    spoil(file);
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const inUse = (): number => {
      collect();
      return process.memoryUsage().heapUsed;
    };
    const before = inUse();
    let held = 0;
    io.atRead = (from) => {
      if (from >= 4 * PIECE) held = Math.max(held, inUse() - before);
    };
    expect(repairMemoryEventLog({ filePath: file, fsync: false }).status).toBe("repaired");
    // The events read by then take more than 4 MB.
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThan(2 * PIECE);
  });

  it("says that the log was repaired when only the check after it does not fit", () => {
    const { file } = largeLog(),
      damaged = spoil(file);
    let message = "";
    try {
      repairMemoryEventLog({
        filePath: file,
        fsync: false,
        now: () => "2026-01-02T03:04:05.000Z",
        anchorSink: () => {
          io.longestText = PIECE;
          io.heapTaken = 990 * 1024 * 1024;
        },
      });
    } catch (error) {
      message = (error as Error).message;
    }
    const backup = `${file}.pre-repair-2026-01-02T03-04-05.000Z`;
    expect(message).toBe(
      `The memory event log was repaired: it ends at seq 10 now, and 3 event(s) were dropped. The log as it was before is at ${backup}. Only the last check of it did not run: The memory event log is too large for the memory this process may use (1000 MB): an open log takes about twice the size of its file. Give the process more, for example NODE_OPTIONS=--max-old-space-size=2000, and start it again.`,
    );
    expect(readFileSync(backup).equals(damaged)).toBe(true);
    Object.assign(io, { longestText: undefined, heapTaken: 0 });
    expect(open(file).loadReport()).toMatchObject({
      loadedEvents: 11,
      verified: true,
      anchor: "ok",
    });
  });

  it("says that the log was repaired when its anchor can not be written", () => {
    const { file } = largeLog();
    spoil(file);
    io.atWrite = (written) => {
      if (written.startsWith('{"protocol":"omega-memory-event-anchor'))
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
          syscall: "write",
        });
    };
    const repair = () => repairMemoryEventLog({ filePath: file, fsync: false });
    expect(repair).toThrow(
      /^The memory event log was repaired: it ends at seq 10 now, and 3 event\(s\) were dropped\. The log as it was before is at .*\. Its anchor or the record of the repair could not be written, so run the repair again: The memory event log file could not be replaced \(ENOSPC\)\.$/,
    );
    io.atWrite = undefined;
    expect(repair()).toMatchObject({ status: "repaired", keptThroughSeq: 10 });
    expect(open(file).loadReport()).toMatchObject({
      loadedEvents: 11,
      verified: true,
      anchor: "ok",
    });
  });

  it("cuts nothing when the backup is not the log", () => {
    const { dir, file } = largeLog(),
      damaged = spoil(file),
      names = readdirSync(dir).sort();
    io.atCopy = (copy) => truncateSync(copy, damaged.length - 1);
    expect(() => repairMemoryEventLog({ filePath: file, fsync: false })).toThrow(
      "did not match the original; nothing was changed.",
    );
    expect(readFileSync(file).equals(damaged)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(names);
  });

  it("cuts nothing when another process added to the log meanwhile", () => {
    const { file } = largeLog(),
      damaged = spoil(file);
    io.atNewFile = () => {
      io.atNewFile = undefined;
      appendFileSync(file, "theirs\n");
    };
    expect(() => repairMemoryEventLog({ filePath: file, fsync: false })).toThrow(
      "The memory event log changed while it was repaired, so it was left as it was.",
    );
    expect(readFileSync(file).equals(Buffer.concat([damaged, Buffer.from("theirs\n")]))).toBe(true);
  });

  it("counts any number of dropped events", () => {
    const events = Array.from({ length: 600_000 }, (_, seq) => ({ id: `e${seq}`, seq }));
    const load = () => ({ events, report: undefined });
    const eventStore = { load, append: () => {}, repair: () => ({ quarantineTable: "q" }) };
    expect(
      repairMemoryEventLog({
        eventStore: eventStore as unknown as MemoryEventStore,
        dryRun: true,
      }),
    ).toMatchObject({
      status: "would_repair",
      dropped: { events: 600_000, fromSeq: 0, toSeq: 599_999 },
    });
  }, 60_000);
});

// ---- the same answers as a reader that takes the file as one text ----

/** What the log answered when it read the whole file as one text. */
function asOneText(bytes: Buffer): unknown {
  const raw = bytes.toString("utf8"),
    quarantined: unknown[] = [],
    ids: string[] = [];
  const cut = (line: string): string => (line.length > 200 ? `${line.slice(0, 200)}...` : line);
  const lines = raw.length === 0 ? [] : raw.split("\n");
  if (raw.endsWith("\n")) lines.pop();
  lines.forEach((line, index) => {
    if (index === lines.length - 1 && !raw.endsWith("\n"))
      return void quarantined.push({
        line: index + 1,
        code: "torn_trailing",
        reason: "un-terminated trailing line (partial write)",
        raw: cut(line),
      });
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return void quarantined.push({
        line: index + 1,
        code: "invalid_json",
        reason: "not valid JSON",
        raw: cut(line),
      });
    }
    const event = tryReviveEvent(parsed);
    if (event === undefined)
      quarantined.push({
        line: index + 1,
        code: "invalid_event",
        reason: "not a well-formed MemoryEvent",
        raw: cut(line),
      });
    else ids.push(event.id);
  });
  return {
    totalLines: lines.length,
    loadedEvents: ids.length,
    quarantined,
    tornTail: raw.length > 0 && !raw.endsWith("\n"),
    ids,
  };
}

const LF = Buffer.from("\n"),
  NUL = Buffer.alloc(4096);
/** Six events; the fourth is a line of more than two pieces. `good` is the file, `lines` its lines, `fork` what a second writer added after the fourth. */
function sample(): { good: Buffer; lines: Buffer[]; fork: Buffer } {
  const dir = folder(),
    file = path.join(dir, "events.jsonl"),
    other = path.join(dir, "other.jsonl"),
    log = open(file);
  for (let index = 0; index < 6; index += 1)
    add(
      log,
      `e${index}`,
      index === 3 ? `long ${"é漢🙂x".repeat(260_000)}` : `note ${index} café 漢字 🙂`,
    );
  const good = readFileSync(file),
    lines: Buffer[] = [];
  for (let from = 0, end = good.indexOf(10); end >= 0; from = end + 1, end = good.indexOf(10, from))
    lines.push(good.subarray(from, end));
  const four = together(lines.slice(0, 4));
  writeFileSync(other, four);
  add(open(other, { anchor: false }), "fork", "second writer");
  return { good, lines, fork: readFileSync(other).subarray(four.length, -1) };
}
function together(lines: readonly Buffer[]): Buffer {
  return Buffer.concat(lines.flatMap((line) => [line, LF]));
}

const { good, lines, fork } = sample();
const [first, second, , long, , last] = lines as [Buffer, Buffer, Buffer, Buffer, Buffer, Buffer];
const DAMAGED: Record<string, Buffer> = {
  "nothing damaged": good,
  "an empty file": Buffer.alloc(0),
  "only a line feed": LF,
  "only NUL bytes": NUL,
  "the last line cut in the middle": good.subarray(0, -40),
  "the last line cut inside a character": Buffer.concat([
    together(lines.slice(0, 5)),
    last.subarray(0, last.indexOf("🙂") + 2),
  ]),
  "the last line without its line feed": good.subarray(0, -1),
  "a line longer than one piece, cut": Buffer.concat([
    together(lines.slice(0, 3)),
    long.subarray(0, 2_000_001),
  ]),
  "a line cut in the middle of the file": together([
    first,
    second.subarray(0, 60),
    ...lines.slice(2),
  ]),
  "a long line cut in the middle of the file": together([
    ...lines.slice(0, 3),
    long.subarray(0, 2_000_001),
    ...lines.slice(4),
  ]),
  "an empty line and a line of blanks": together([
    first,
    Buffer.alloc(0),
    Buffer.from(" \t "),
    ...lines.slice(1),
  ]),
  "NUL bytes between the lines": together([first, NUL, ...lines.slice(1)]),
  "NUL bytes at the end": Buffer.concat([good, NUL]),
  "carriage returns": together(lines.map((line) => Buffer.concat([line, Buffer.from("\r")]))),
  "a byte order mark": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), good]),
  "two writers": together([...lines.slice(0, 4), fork, ...lines.slice(4)]),
  "a missing line": together([...lines.slice(0, 2), ...lines.slice(3)]),
  "bytes that are no text": together([first, Buffer.from([0xff, 0xfe, 0x80]), ...lines.slice(1)]),
  "JSON that is no event": together([
    first,
    Buffer.from('{"a":1}'),
    Buffer.from("7"),
    ...lines.slice(1),
  ]),
  "junk of 200 and of 201 letters": together([
    Buffer.from("漢".repeat(200)),
    Buffer.from("漢".repeat(201)),
    ...lines,
  ]),
};

describe("a damaged log gives the same answers as when it was read as one text", () => {
  it.each(Object.keys(DAMAGED))("%s", (name) => {
    const bytes = DAMAGED[name]!,
      file = path.join(folder(), "events.jsonl");
    writeFileSync(file, bytes);
    const log = open(file, { readOnly: true }),
      report = log.loadReport()!;
    expect({
      totalLines: report.totalLines,
      loadedEvents: report.loadedEvents,
      quarantined: report.quarantined,
      tornTail: report.tornTail,
      ids: log.list().map((event) => event.id),
    }).toEqual(asOneText(bytes));
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });

  it("a cut last line is cut off where it starts, whatever bytes stand before it", () => {
    const file = path.join(folder(), "events.jsonl");
    // As one text each of these bytes became a character of three bytes, so the cut came six bytes too late.
    const before = Buffer.concat([first, LF, Buffer.from([0xff, 0xfe, 0x80]), LF]),
      tail = second.subarray(0, 50);
    writeFileSync(file, Buffer.concat([before, tail]));
    const log = open(file, { anchor: false });
    const added = add(log, "after", "the next one");
    expect(
      readFileSync(file).equals(Buffer.concat([before, Buffer.from(`${JSON.stringify(added)}\n`)])),
    ).toBe(true);
    expect(log.loadReport()!.repairs).toMatchObject([{ droppedBytes: 50, line: 3 }]);
  });
});

describe("a log that cannot be opened says why", () => {
  it("names what stands in the way and what helps, and no path", () => {
    const dir = path.join(folder(), "secret-place"),
      file = path.join(dir, "events.jsonl");
    mkdirSync(dir);
    add(open(file), "e0", "one");
    const failure = (code: string): string => {
      io.openFails = code;
      try {
        open(file);
      } catch (error) {
        return (error as Error).message;
      } finally {
        io.openFails = undefined;
      }
      return "it opened";
    };
    expect(failure("EACCES")).toBe(
      "The memory event log file could not be opened (EACCES). No event was written. Omega may not use this file or its folder: check who owns them, then try again.",
    );
    expect(failure("EMFILE")).toContain(
      "(EMFILE). No event was written. This process has too many files open: raise the limit (ulimit -n)",
    );
    expect(failure("ERR_STRING_TOO_LONG")).toBe(
      "The memory event log file could not be opened (ERR_STRING_TOO_LONG). No event was written.",
    );
  });

  it("stops with a plain reason before the memory of the process is full", () => {
    const file = path.join(folder(), "events.jsonl");
    writeFileSync(file, "");
    truncateSync(file, PIECE); // one line of NUL bytes, then two more
    appendFileSync(file, "\n\n");
    // The size of the heap counts garbage too: a log that can be one text opened before, and is never refused for it.
    io.heapTaken = 990 * 1024 * 1024;
    expect(open(file, { readOnly: true }).loadReport()).toMatchObject({
      totalLines: 2,
      loadedEvents: 0,
    });
    io.longestText = PIECE;
    io.heapTaken = 720 * 1024 * 1024;
    expect(open(file, { readOnly: true }).loadReport()).toMatchObject({
      totalLines: 2,
      loadedEvents: 0,
    });
    // The limit of 1,000 MB counts up to 192 MB for new objects, however few of them there are at the moment.
    const full = "The memory event log is too large for the memory this process may use";
    for (const newSpace of [512 * 1024, 32 * 1024 * 1024, 128 * 1024 * 1024]) {
      Object.assign(io, { heapTaken: 735 * 1024 * 1024, newSpace });
      expect(() => open(file, { readOnly: true })).toThrow(
        `${full} (1000 MB): an open log takes about twice the size of its file. Nothing was changed. Give the process more, for example NODE_OPTIONS=--max-old-space-size=2000, and start it again.`,
      );
    }
    // Somebody gave new objects more than Node does by itself, so less is left for the events.
    Object.assign(io, { heapTaken: 560 * 1024 * 1024, newSpace: 256 * 1024 * 1024 });
    expect(() => open(file, { readOnly: true })).toThrow(full);
  });

  it.each([
    ["22.18.0", "bytes"],
    ["23.11.1", "bytes"],
    ["24.9.0", "bytes"],
    ["24.12.0", "bytes"],
    ["24.13.0", "bytes"],
    ["25.4.0", "bytes"],
    ["24.13.1", "letters"],
    ["24.24.0", "letters"],
    ["25.5.0", "letters"],
    ["26.15.1", "letters"],
  ])("refuses a log only when it can not be one text: Node %s counts its %s", (node, counts) => {
    const file = path.join(folder(), "events.jsonl"),
      text = `${"漢字 é🙂x".repeat(300_000)}\n`.repeat(3);
    writeFileSync(file, text);
    onNode(node);
    io.heapTaken = 990 * 1024 * 1024;
    const opens = (): boolean => {
      try {
        return open(file, { readOnly: true }).loadReport()!.totalLines === 3;
      } catch {
        return false;
      }
    };
    io.longestText = text.length;
    expect(opens()).toBe(counts === "letters");
    io.longestText = text.length - 1;
    expect(opens()).toBe(false);
    io.longestText = Buffer.byteLength(text);
    io.read = 0;
    expect(opens()).toBe(true);
    // The letters are counted once at most, not again for every piece.
    io.longestText = text.length;
    io.read = 0;
    opens();
    expect(io.read).toBeLessThanOrEqual(2 * Buffer.byteLength(text));
  });

  it.each([
    ["whose last letter is cut", [], [0xe6, 0xbc]],
    ["with a byte that is no text", [0xff], []],
    ["with half of a letter pair", [0xed, 0xa0, 0x80], []],
  ])("counts the bytes of a log %s on every Node, as Node does", (_damage, before, after) => {
    const file = path.join(folder(), "events.jsonl"),
      log = Buffer.concat([
        Buffer.from(before),
        Buffer.from(`${"漢字 é🙂x".repeat(300_000)}\n`.repeat(3)),
        Buffer.from(after),
      ]);
    writeFileSync(file, log);
    io.heapTaken = 990 * 1024 * 1024;
    for (const node of ["24.13.0", "24.13.1", "26.15.1"]) {
      onNode(node);
      io.longestText = log.length - 1;
      expect(() => open(file, { readOnly: true })).toThrow(
        "The memory event log is too large for the memory this process may use",
      );
      io.longestText = log.length;
      expect(open(file, { readOnly: true }).loadReport()).toMatchObject({ loadedEvents: 0 });
    }
  });
});
