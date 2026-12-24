// Opening a queue while another process is using, or creating, the same log. Each interleaving is forced, not raced for.
import fs, {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkQueue } from "./harness-os/process-queue/queue.js";

const job = (key: string) => ({ idempotencyKey: key, kind: "job", payload: {} });
const eventsIn = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map(
      (line) => JSON.parse(line) as { seq: number; type: string; item: { idempotencyKey: string } },
    );

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-queue-open-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Run `open`, and run `other` once, right after `open` first looked for the log (`existsSync`) or read its bytes. */
function openWhile<T>(file: string, after: "look" | "read", other: () => void, open: () => T): T {
  const real = { existsSync: fs.existsSync, openSync: fs.openSync, readFileSync: fs.readFileSync };
  let logFd: number | undefined;
  let ran = false;
  const once = () => {
    if (!ran) {
      ran = true;
      restore();
      other();
    }
  };
  const restore = () => {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  };
  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    const fd = real.openSync(...args);
    if (args[0] === file) logFd = fd;
    return fd;
  }) as typeof fs.openSync;
  fs.existsSync = (target) => {
    const found = real.existsSync(target);
    if (after === "look" && target === file) once();
    return found;
  };
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    const bytes = real.readFileSync(...args);
    if (after === "read" && (args[0] === file || args[0] === logFd)) once();
    return bytes;
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    return open();
  } finally {
    restore();
    expect(ran).toBe(true);
  }
}

describe("a queue opened on a log another process appends to", () => {
  it("dedupes against a job added between its read of the log and the end of its open", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    const b = openWhile(
      file,
      "read",
      () => a.enqueue(job("same")),
      () => createWorkQueue({ filePath: file }),
    );

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.list().map((item) => item.idempotencyKey)).toEqual(["first", "same"]);
    expect(eventsIn(file).map((event) => event.item.idempotencyKey)).toEqual(["first", "same"]);
  });

  it("does not lease a job another worker leased in that gap, and that worker can complete it", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("once"));
    let leaseId = "";
    const b = openWhile(
      file,
      "read",
      () => {
        leaseId = a.lease("worker-a")!.leaseId;
      },
      () => createWorkQueue({ filePath: file }),
    );

    expect(b.lease("worker-b")).toBeUndefined();
    expect(a.complete(leaseId).state).toBe("done");
    expect(b.list().map((item) => item.state)).toEqual(["done"]);
    expect(eventsIn(file).map((event) => event.type)).toEqual(["enqueued", "leased", "completed"]);
  });

  it("dedupes against the first job of a log created while it opened", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    const b = openWhile(
      file,
      "look",
      () => a.enqueue(job("same")),
      () => createWorkQueue({ filePath: file }),
    );

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(eventsIn(file)).toHaveLength(1);
  });

  it("reads a log that another file of the same size replaced while it opened", () => {
    const file = path.join(root, "work.jsonl");
    const next = path.join(root, "next.jsonl");
    createWorkQueue({ filePath: file }).enqueue(job("first"));
    const first = readFileSync(file, "utf8");
    writeFileSync(next, first);
    createWorkQueue({ filePath: next }).enqueue(job("same"));
    // Spaces after the first event: only the inode tells the two files apart.
    writeFileSync(file, `${first.trimEnd().padEnd(readFileSync(next).length - 1)}\n`);
    const b = openWhile(
      file,
      "read",
      () => renameSync(next, file),
      () => createWorkQueue({ filePath: file }),
    );

    expect(b.enqueue(job("same")).deduped).toBe(true);
  });

  it("applies a last line that was half written when it opened, once the line is whole", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    const whole = readFileSync(file);
    a.enqueue(job("same"));
    const line = readFileSync(file).subarray(whole.length);
    for (const cut of [1, Math.floor(line.length / 2), line.length - 1]) {
      writeFileSync(file, Buffer.concat([whole, line.subarray(0, cut)]));
      const b = createWorkQueue({ filePath: file });
      appendFileSync(file, line.subarray(cut));
      expect(b.enqueue(job("same")).deduped).toBe(true);
      expect(b.listEvents()).toHaveLength(2);
    }
  });

  it("keeps working when the half line a stopped process left ends in a digit", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    appendFileSync(file, '{"protocol":"omega-work-queue-event/v0","seq":1');
    const b = createWorkQueue({ filePath: file });
    a.enqueue(job("same"));

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.list()).toHaveLength(2);
  });

  /** An open queue `b`, and `write` by another process whose last line then lost its final `bytes`. */
  function openBeforeCut(bytes: number, write: (a: ReturnType<typeof createWorkQueue>) => void) {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    const b = createWorkQueue({ filePath: file });
    expect(b.list()).toHaveLength(1);
    write(a);
    truncateSync(file, readFileSync(file).length - bytes);
    return { file, b };
  }

  it("dedupes against a job whose writer stopped before the newline, after the queue was open", () => {
    const { file, b } = openBeforeCut(1, (a) => a.enqueue(job("same")));

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.enqueue(job("next")).deduped).toBe(false);
    expect(eventsIn(file).map((event) => [event.seq, event.item.idempotencyKey])).toEqual([
      [0, "first"],
      [1, "same"],
      [2, "next"],
    ]);
    expect(createWorkQueue({ filePath: file }).listEvents()).toEqual(b.listEvents());
  });

  it("does not lease a job again when the lease on it is stored without its newline", () => {
    let leaseId = "";
    const { file, b } = openBeforeCut(1, (a) => {
      leaseId = a.lease("worker-a")!.leaseId;
    });

    expect(b.lease("worker-b")).toBeUndefined();
    expect(b.complete(leaseId).state).toBe("done");
    expect(eventsIn(file).map((event) => event.type)).toEqual(["enqueued", "leased", "completed"]);
  });

  it("applies every event of one read, also a last one without its newline", () => {
    const { file, b } = openBeforeCut(1, (a) => {
      a.enqueue(job("second"));
      a.enqueue(job("same"));
    });

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.list().map((item) => item.idempotencyKey)).toEqual(["first", "second", "same"]);
    expect(eventsIn(file)).toHaveLength(3);
  });

  it("leaves out a last line that was cut inside the event, and goes on after it", () => {
    const { file, b } = openBeforeCut(2, (a) => a.enqueue(job("lost")));

    expect(b.list().map((item) => item.idempotencyKey)).toEqual(["first"]);
    expect(b.enqueue(job("next")).deduped).toBe(false);
    for (const queue of [b, createWorkQueue({ filePath: file })]) {
      expect(queue.list().map((item) => item.idempotencyKey)).toEqual(["first", "next"]);
    }
  });

  it("opens without the lock: a held lock does not delay it and it leaves none behind", () => {
    const file = path.join(root, "work.jsonl");
    createWorkQueue({ filePath: file }).enqueue(job("first"));
    const heldBy = JSON.stringify({ pid: process.pid });
    writeFileSync(`${file}.lock`, heldBy);
    expect(createWorkQueue({ filePath: file }).list()).toHaveLength(1);
    expect(readFileSync(`${file}.lock`, "utf8")).toBe(heldBy);
    rmSync(`${file}.lock`);
    createWorkQueue({ filePath: file });
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});
