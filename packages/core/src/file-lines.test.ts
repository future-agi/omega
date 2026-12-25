import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

// A log grows without a bound, and JavaScript has no text above about 512 MB. No log is read whole any more: these
// tests record the size of every single read and hold it against the size of a piece.
const io = vi.hoisted(() => ({ largest: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const read = actual.readFileSync(...args);
      io.largest = Math.max(io.largest, read.length);
      return read;
    },
    readSync: (...args: unknown[]) => {
      const read = (actual.readSync as (...given: unknown[]) => number)(...args);
      io.largest = Math.max(io.largest, read);
      return read;
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const read = await actual.readFile(...args);
      if (String(args[0]).endsWith(".archive.jsonl"))
        io.largest = Math.max(io.largest, read.length);
      return read;
    },
  };
});

const { FileAgentMailboxStore } = await import("./agent-mailbox.js");
const { fileDigestSync, fileLinesSync } = await import("./file-lines.js");
const { createWorkQueue } = await import("./harness-os/process-queue/index.js");
const { parseJsonl, readJsonlSync, repairJsonlTailSync } = await import(
  "./harness-os/runtime/persistence.js"
);

const PIECE = 1024 * 1024;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function newFile(content: string | Buffer = ""): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-file-lines-"));
  dirs.push(dir);
  const file = path.join(dir, "log.jsonl");
  writeFileSync(file, content);
  io.largest = 0;
  return file;
}
function linesOf(file: string): { text: string; start: number; terminated: boolean }[] {
  const fd = openSync(file, "r");
  try {
    return Array.from(fileLinesSync(fd), (line) => ({
      text: line.bytes.toString("utf8"),
      start: line.start,
      terminated: line.terminated,
    }));
  } finally {
    closeSync(fd);
  }
}

describe("the lines of a file", () => {
  it("are read by the same code in core and in memory", () => {
    const read = (file: string): string =>
      readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
    expect(read("../../memory/src/internal/file-lines.ts")).toBe(read("./file-lines.ts"));
  });

  it.each<[string, Buffer]>([
    ["an empty file", Buffer.alloc(0)],
    ["one line feed", Buffer.from("\n")],
    ["empty lines and carriage returns", Buffer.from("a\r\n\n\r\nb")],
    ["a line of exactly one piece", Buffer.from(`${"x".repeat(PIECE)}\ny\n`)],
    [
      "a line feed as the first byte of a piece",
      Buffer.from(`${"x".repeat(PIECE)}\n${"y".repeat(PIECE - 1)}\n`),
    ],
    [
      "characters that lie across two pieces",
      Buffer.from(`${"漢🙂é".repeat(400_000)}\n${"🙂".repeat(300_000)}`),
    ],
    [
      "a byte order mark and damaged bytes",
      Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x0a, 0xe6, 0xbc, 0x0a, 0x00]),
    ],
  ])("are those of the whole text: %s", (_name, bytes) => {
    const file = newFile(bytes);
    const lines = linesOf(file),
      whole = bytes.toString("utf8");
    expect(lines.map((line) => line.text + (line.terminated ? "\n" : "")).join("")).toBe(whole);
    expect(lines).toHaveLength(
      whole.split("\n").length - (whole === "" || whole.endsWith("\n") ? 1 : 0),
    );
    for (const line of lines) expect(line.start === 0 || bytes[line.start - 1] === 0x0a).toBe(true);
    expect(io.largest).toBeLessThanOrEqual(PIECE);
  });

  it("have the digest of the whole file", async () => {
    const { createHash } = await import("node:crypto");
    const bytes = Buffer.from("0123456789".repeat(300_000)),
      fd = openSync(newFile(bytes), "r");
    expect(fileDigestSync(fd)).toBe(createHash("sha256").update(bytes).digest("hex"));
    closeSync(fd);
  });
});

describe("a log larger than one piece is never whole in memory", () => {
  const record = (index: number): string =>
    JSON.stringify({ index, text: "wörter 漢字 🙂 ".repeat(30_000) });

  it("as records, with a damaged line counted and a cut last line cut off", () => {
    const good = `${record(0)}\nnot json\n\n${record(1)}\r\n${record(2)}\n${record(3)}\n`;
    const file = newFile(good);
    expect(Buffer.byteLength(good)).toBeGreaterThan(2 * PIECE);
    expect(readJsonlSync(file)).toEqual(parseJsonl(good));
    expect(repairJsonlTailSync(file)).toBe("none");
    appendFileSync(file, Buffer.from('{"index":4,"text":"漢').subarray(0, -1));
    expect(repairJsonlTailSync(file)).toBe("truncated");
    appendFileSync(file, record(4));
    expect(repairJsonlTailSync(file)).toBe("completed");
    expect(io.largest).toBeLessThanOrEqual(PIECE);
    expect(readFileSync(file, "utf8")).toBe(`${good}${record(4)}\n`);
  });

  it("as the log of a work queue", () => {
    const file = newFile();
    const queue = createWorkQueue({ filePath: file });
    for (let index = 0; index < 8; index += 1)
      queue.enqueue({
        tenantId: "t",
        kind: "note",
        idempotencyKey: `item-${index}`,
        payload: { text: "漢字 ".repeat(40_000) },
      });
    expect(readFileSync(file).length).toBeGreaterThan(2 * PIECE);
    appendFileSync(file, '{"half');
    io.largest = 0;
    expect(createWorkQueue({ filePath: file }).list()).toHaveLength(8);
    expect(io.largest).toBeLessThanOrEqual(PIECE);
  }, 60_000);

  it("as the archive of a mailbox", async () => {
    const file = path.join(path.dirname(newFile()), "mailboxes.json"),
      archive = `${file}.archive.jsonl`;
    const lead = { id: "agent:main", kind: "agent" as const },
      worker = { id: "agent:worker", kind: "agent" as const };
    const at = (second: number): string =>
      new Date(Date.UTC(2026, 0, 1) + second * 1000).toISOString();
    const store = new FileAgentMailboxStore(file);
    const session = await store.saveSession({
      id: "s",
      objective: "Archive",
      participants: [
        { endpoint: lead, role: "main" },
        { endpoint: worker, role: "worker" },
      ],
      createdAt: at(0),
    });
    for (let index = 0; index < 100; index += 1) {
      const createdAt = at(index * 3);
      await store.appendDelivery({
        id: `d-${index}`,
        sessionId: session.id,
        createdAt,
        message: {
          id: `m-${index}`,
          timestamp: createdAt,
          from: lead,
          to: worker,
          intent: "delegation",
          content: "work 漢字 ".repeat(2_000),
        },
      });
      const claimed = await store.claimNextDelivery({ sessionId: session.id }, worker, {
        now: at(index * 3 + 1),
      });
      await store.acknowledgeDelivery(claimed!.id, {
        by: worker,
        status: "handled",
        at: at(index * 3 + 2),
      });
    }
    expect(readFileSync(archive).length).toBeGreaterThan(PIECE);
    const again = JSON.parse(readFileSync(archive, "utf8").split("\n")[0]!) as { id: string };
    expect(again.id).toBe("d-0");
    appendFileSync(
      archive,
      `${JSON.stringify({ ...again, metadata: { line: "last" } })}\nnot json "d-0"\n`,
    );
    io.largest = 0;
    const later = new FileAgentMailboxStore(file);
    expect(await later.getDelivery("d-0")).toMatchObject({
      id: "d-0",
      status: "acknowledged",
      metadata: { line: "last" }, // the last line of an id counts
    });
    expect(await later.getDelivery("d-none")).toBeUndefined();
    expect((await later.listDeliveries({ sessionId: session.id })).length).toBe(100);
    expect(io.largest).toBeLessThanOrEqual(PIECE);
  }, 60_000);
});
