import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarnessOs } from "./create-harness-os.js";
import { loadProcessKernel } from "./durable-process-kernel.js";
import { runWithPersistenceSyncIoForTest } from "./persistence.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    copyFileSync: vi.fn(actual.copyFileSync),
    linkSync: vi.fn(actual.linkSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const dirs: string[] = [];
let lines: string[] = [];
let at = 0;
beforeEach(() => {
  at = Date.parse("2026-01-02T03:04:05.000Z");
  lines = [];
  vi.spyOn(console, "warn").mockImplementation((...args) => {
    lines.push(args.join(" "));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const call of [copyFileSync, linkSync, renameSync]) vi.mocked(call).mockReset(); // back to the real ones
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-process-record-"));
  dirs.push(dir);
  const file = path.join(dir, "kernel.snapshot.json");
  const boot = () => loadProcessKernel({ snapshotPath: file, now: () => at });
  return {
    dir,
    file,
    copy: `${file}.bak`,
    boot,
    kept: () =>
      readdirSync(dir).filter(
        (name) => !["kernel.snapshot.json", "kernel.snapshot.json.bak"].includes(name),
      ),
  };
}
/** One agent that spent 1, 2 and 3 dollars, a minute apart: 6 in the record, 3 in its copy. */
function spend(boot: ReturnType<typeof fixture>["boot"]) {
  const kernel = boot();
  kernel.spawn({ id: "agent", identity: { role: "worker" } });
  kernel.start("agent");
  for (const costUsd of [1, 2, 3]) {
    at += 60_000;
    kernel.recordSpend("agent", { costUsd, sourceId: `call-${costUsd}` });
  }
  return kernel;
}
const damages: { name: string; damage: (good: string) => string }[] = [
  { name: "cut in half", damage: (good) => good.slice(0, good.length / 2) },
  { name: "empty", damage: () => "" },
  { name: "filled with zeros", damage: (good) => "\0".repeat(good.length) },
  { name: "not a process record", damage: () => "{}" },
  {
    name: "a record with an unknown status",
    damage: (good) => good.replace('"status":"running"', '"status":"runnimg"'),
  },
  {
    name: "a cost entry without its details",
    damage: (good) => {
      const record = JSON.parse(good);
      record.processes[0].events.at(-1).metadata = null;
      return JSON.stringify(record);
    },
  },
];

describe("a damaged process record", () => {
  it.each(damages)(
    "$name: starts from the copy, keeps the damaged file and says so in one line",
    ({ damage }) => {
      const { dir, file, copy, boot, kept } = fixture();
      spend(boot);
      const bytes = damage(readFileSync(file, "utf8"));
      writeFileSync(file, bytes);

      const kernel = boot();
      expect(kernel.getProcess("agent")).toMatchObject({
        status: "running",
        spend: { costUsd: 3 },
      });
      expect(kept()).toHaveLength(1);
      const damaged = path.join(dir, kept()[0]!);
      expect(readFileSync(damaged, "utf8")).toBe(bytes);
      expect(lines).toEqual([
        `The process record ${file} was damaged, so Omega uses its copy from 2026-01-02T03:06:05.000Z. ` +
          `Spending and other changes recorded after that may be missing. The damaged file is kept as ${damaged}.`,
      ]);

      // The cost that was lost can be recorded again, those in the copy count once, and the next start is quiet.
      kernel.recordSpend("agent", { costUsd: 2, sourceId: "call-2" });
      kernel.recordSpend("agent", { costUsd: 3, sourceId: "call-3" });
      expect(boot().getProcess("agent")?.spend.costUsd).toBe(6);
      expect(existsSync(copy)).toBe(true);
      expect(lines).toHaveLength(1);
      expect(kept()).toHaveLength(1);
    },
  );

  it("puts the copy back in place at once, so a kill before the next save does not start an empty record", () => {
    const { file, copy, boot } = fixture();
    spend(boot);
    writeFileSync(file, "");
    boot();
    expect(readFileSync(file, "utf8")).toBe(readFileSync(copy, "utf8"));
    expect(boot().getProcess("agent")?.spend.costUsd).toBe(3);
    expect(lines).toHaveLength(1);
  });

  it.each([undefined, "{"])(
    "stops with the file and what to do when there is no good copy (copy: %s)",
    (copyText) => {
      const { dir, file, copy, boot } = fixture();
      writeFileSync(file, '{"protocol":');
      if (copyText !== undefined) writeFileSync(copy, copyText);
      const before = readdirSync(dir);
      let error: unknown;
      try {
        boot();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(SyntaxError);
      expect((error as Error).message).toBe(
        `The process record ${file} is damaged, and there is no good copy at ${copy}. ${file} is not valid JSON at line 1 column 13. ` +
          "It holds what every agent has spent, so Omega does not start without it. Put the file back from a backup, " +
          "or move it away to start with an empty record: earlier spending is then no longer counted.",
      );
      expect(readdirSync(dir)).toEqual(before);
      expect(readFileSync(file, "utf8")).toBe('{"protocol":');
      expect(lines).toEqual([]);
    },
  );

  it("keeps the class of the error a wrong cost entry always gave when there is no good copy", () => {
    const { file, copy, boot } = fixture();
    spend(boot);
    rmSync(copy);
    writeFileSync(file, damages.at(-1)!.damage(readFileSync(file, "utf8")));
    expect(() => boot()).toThrow(TypeError);
    expect(() => boot()).toThrow(
      `The process record ${file} is damaged, and there is no good copy at ${copy}. Cannot convert undefined or null to object. It holds`,
    );
  });

  it("stops with what to do when the copy cannot be put in place, and leaves everything as it was", () => {
    const { dir, file, copy, boot } = fixture();
    spend(boot);
    writeFileSync(file, "{");
    const before = readdirSync(dir);
    const full = {
      openSync: () => {
        throw new Error("fixture-full");
      },
    };
    let error: unknown;
    try {
      runWithPersistenceSyncIoForTest(full, () => boot());
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SyntaxError);
    expect((error as Error).message).toBe(
      `The process record ${file} is damaged, and its copy ${copy} could not be put in its place: fixture-full. ` +
        `${file} is not valid JSON at line 1 column 2. It holds what every agent has spent, so Omega does not start without it. ` +
        "Make sure that Omega can write in this folder and that the disk is not full, then start again.",
    );
    expect(readdirSync(dir)).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe("{");
    expect(lines).toEqual([]);
    expect(boot().getProcess("agent")?.spend.costUsd).toBe(3);
  });

  it("a harness root starts from the copy", async () => {
    const rootDir = fixture().dir;
    const first = createHarnessOs({ rootDir });
    first.processes.spawn({ id: "agent", identity: { role: "worker" } });
    first.processes.start("agent");
    first.processes.recordSpend("agent", { costUsd: 1 });
    first.processes.heartbeat("agent");
    await first.close();
    const file = path.join(rootDir, "process", "kernel.snapshot.json");
    writeFileSync(file, readFileSync(file, "utf8").slice(0, 100));
    const second = createHarnessOs({ rootDir });
    expect(second.processes.getProcess("agent")?.spend.costUsd).toBe(1);
    await second.close();
    expect(lines).toHaveLength(1);
  });
});

describe("a process record that is not damaged", () => {
  it("from a newer Omega stops the start as before: the older copy does not take over", () => {
    const { file, copy, boot, kept } = fixture();
    spend(boot);
    const newer = JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version: 99 });
    writeFileSync(file, newer);
    const refused = (from: string) =>
      expect.objectContaining({
        code: "unsupported_snapshot_version",
        message:
          `This version of Omega cannot read the process record ${file}. ` +
          "Unsupported kernel snapshot version 99; supported: 1. Start the version of Omega that wrote it. " +
          `If no other version did, the file is damaged: put it back from ${from}.`,
      });
    expect(() => boot()).toThrow(refused(`its copy ${copy}`));
    rmSync(copy);
    expect(() => boot()).toThrow(refused("a backup"));
    expect(readFileSync(file, "utf8")).toBe(newer);
    expect(kept()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("that somebody removed starts an empty record, keeps the copy out of the way of the next saves and says so", () => {
    const { dir, file, copy, boot, kept } = fixture();
    spend(boot);
    const copied = readFileSync(copy, "utf8");
    rmSync(file);
    const kernel = boot();
    expect(kernel.listProcesses()).toEqual([]);
    const name = path.join(dir, kept()[0]!);
    expect(lines).toEqual([
      `The process record ${file} is missing, so Omega starts with an empty one and does not count earlier spending. ` +
        `To get it back, stop Omega and move ${name} (from 2026-01-02T03:06:05.000Z) to ${file}.`,
    ]);
    kernel.spawn({ id: "new", identity: { role: "worker" } });
    kernel.start("new");
    expect(readFileSync(name, "utf8")).toBe(copied);
    renameSync(name, file);
    expect(boot().getProcess("agent")?.spend.costUsd).toBe(3);
  });

  it("but cannot be read stops the start as before: the older copy does not take over", () => {
    const { file, copy, boot, kept } = fixture();
    spend(boot);
    rmSync(file);
    mkdirSync(file);
    expect(() => boot()).toThrow(expect.objectContaining({ code: "EISDIR", syscall: "read" }));
    expect(existsSync(copy)).toBe(true);
    expect(kept()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("that somebody removed starts an empty record also when the copy cannot be moved out of the way", () => {
    const { file, copy, boot, kept } = fixture();
    spend(boot);
    rmSync(file);
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture-read-only"), { code: "EACCES" });
    });
    expect(boot().listProcesses()).toEqual([]);
    expect(kept()).toEqual([]);
    expect(lines).toEqual([
      `The process record ${file} is missing, so Omega starts with an empty one and does not count earlier spending. ` +
        `To get it back, stop Omega and move ${copy} (from 2026-01-02T03:06:05.000Z) to ${file}. ` +
        "Do that soon: Omega could not move this copy out of the way, and the next changes replace it.",
    ]);
  });

  it("a save that fails over a damaged file does not go back to the copy", () => {
    const { file, boot, kept } = fixture();
    const kernel = spend(boot);
    writeFileSync(file, "{");
    expect(() =>
      runWithPersistenceSyncIoForTest(
        {
          openSync: () => {
            throw new Error("fixture-full");
          },
        },
        () => kernel.heartbeat("agent"),
      ),
    ).toThrow("fixture-full");
    expect(readFileSync(file, "utf8")).toBe("{");
    expect(kept()).toEqual([]);
    expect(lines).toEqual([]);
  });
});

describe("programs that start on one process record in the same millisecond", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: at });
  });

  it("all start with an empty record when the file is gone and another one has just moved the copy", () => {
    const { dir, file, copy, boot, kept } = fixture();
    spend(boot);
    const copied = readFileSync(copy, "utf8");
    rmSync(file);
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      boot(); // the other program is a step ahead
      renameSync(from, to);
    });
    expect(boot().listProcesses()).toEqual([]);
    expect(kept()).toHaveLength(1);
    expect(readFileSync(path.join(dir, kept()[0]!), "utf8")).toBe(copied);
    expect(lines).toHaveLength(1);
  });

  it("never replace the copy another one kept, and each line gives the time of the file it names", () => {
    const { dir, file, copy, boot, kept } = fixture();
    spend(boot);
    const copied = readFileSync(copy, "utf8");
    rmSync(file);
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      spend(boot); // the other program has already saved: there is a new copy
      renameSync(from, to);
    });
    boot();
    const texts = kept().map((name) => readFileSync(path.join(dir, name), "utf8"));
    expect(texts).toHaveLength(2);
    expect(texts).toContain(copied);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const [, name, from] = /move (\S+) \(from (\S+)\)/.exec(line)!;
      expect(JSON.parse(readFileSync(name!, "utf8")).capturedAt).toBe(from);
    }
  });

  it("never replace the damaged file another one kept", () => {
    const { dir, file, boot, kept } = fixture();
    spend(boot);
    writeFileSync(file, "{");
    vi.mocked(copyFileSync).mockImplementationOnce((from, to) => {
      boot(); // the other program has put the copy in place
      copyFileSync(from, to);
    });
    expect(boot().getProcess("agent")?.spend.costUsd).toBe(3);
    expect(kept().map((name) => readFileSync(path.join(dir, name), "utf8"))).toContain("{");
  });
});

describe("the copy of the process record", () => {
  it("is the record one save earlier, and the record itself is in place all the time", () => {
    const { file, copy, boot } = fixture();
    const kernel = spend(boot);
    const before = readFileSync(file, "utf8");
    const inode = statSync(file).ino;
    let atRename = "";
    runWithPersistenceSyncIoForTest(
      {
        renameSync: (from, to) => {
          atRename = readFileSync(file, "utf8");
          renameSync(from, to);
        },
      },
      () => kernel.heartbeat("agent"),
    );
    expect(atRename).toBe(before);
    expect(readFileSync(copy, "utf8")).toBe(before);
    // The replaced file under a second name: no bytes were copied, however large the record is.
    expect(statSync(copy).ino).toBe(inode);
    expect(statSync(file).ino).not.toBe(inode);
  });

  it("is made from a record an earlier version wrote, at the first save", () => {
    const { dir, file, copy, boot } = fixture();
    spend(boot);
    rmSync(copy);
    const earlier = readFileSync(file, "utf8");
    boot().heartbeat("agent");
    expect(readFileSync(copy, "utf8")).toBe(earlier);
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it("is a real copy where the file system has no hard links", () => {
    vi.mocked(linkSync).mockImplementation(() => {
      throw Object.assign(new Error("fixture-no-links"), { code: "EPERM" });
    });
    const { file, copy, boot } = fixture();
    spend(boot);
    expect(statSync(copy).ino).not.toBe(statSync(file).ino);
    writeFileSync(file, "");
    expect(boot().getProcess("agent")?.spend.costUsd).toBe(3);
  });

  it("stays until the next one is whole, so a kill during a save leaves a copy", () => {
    const { copy, boot } = fixture();
    const kernel = spend(boot);
    const earlier = readFileSync(copy, "utf8");
    let atLink = "none";
    vi.mocked(linkSync).mockImplementationOnce(() => {
      if (existsSync(copy)) atLink = readFileSync(copy, "utf8");
      throw new Error("fixture-no-links");
    });
    kernel.heartbeat("agent");
    expect(atLink).toBe(earlier);
  });

  it("is not written into the record that another program has open, when two programs save at once", () => {
    const { dir, file, copy, boot } = fixture();
    const kernel = spend(boot);
    const text = readFileSync(file, "utf8");
    const reader = openSync(file, "r");
    // The other program is one step ahead: it has linked the record to the copy and then replaced the record.
    vi.mocked(linkSync).mockImplementationOnce(() => {
      rmSync(copy, { force: true });
      linkSync(file, copy);
      writeFileSync(`${file}.other`, `${text} `);
      renameSync(`${file}.other`, file);
      throw Object.assign(new Error("fixture-exists"), { code: "EEXIST" });
    });
    kernel.heartbeat("agent");
    const read = readFileSync(reader, "utf8");
    closeSync(reader);
    expect(read).toBe(text);
    expect(readFileSync(copy, "utf8")).toBe(`${text} `);
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it("leaves no other file behind after a save that failed at its last step", () => {
    const { dir, file, copy, boot } = fixture();
    const kernel = spend(boot);
    expect(() =>
      runWithPersistenceSyncIoForTest(
        {
          renameSync: () => {
            throw new Error("fixture-rename");
          },
        },
        () => kernel.heartbeat("agent"),
      ),
    ).toThrow("fixture-rename");
    // Both names are the same file now, and a rename between two names of one file does nothing.
    expect(statSync(copy).ino).toBe(statSync(file).ino);
    kernel.heartbeat("agent");
    expect(readdirSync(dir)).toHaveLength(2);
    expect(statSync(copy).ino).not.toBe(statSync(file).ino);
  });

  it("does not stop a save when it cannot be made", () => {
    const { copy, boot } = fixture();
    const kernel = spend(boot);
    rmSync(copy);
    mkdirSync(path.join(copy, "in the way"), { recursive: true });
    kernel.recordSpend("agent", { costUsd: 4, sourceId: "call-4" });
    expect(boot().getProcess("agent")?.spend.costUsd).toBe(10);
  });
});
