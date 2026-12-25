// `/rewind` in a folder without git: what the checkpoint does not hold stays, and `/redo` puts back all that went.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRewindCheckpointMiddleware,
  createRewindCheckpointStore,
} from "./rewind-checkpoints.js";
import { createRewindSlashCommand } from "./rewind-surface.js";

const platform = process.platform;
const disk = vi.hoisted(() => ({ hasNoBirthDates: false, dates: new Map<string, bigint>() }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const lstatSync = (...args: Parameters<typeof real.lstatSync>) => {
    const stat = real.lstatSync(...args);
    const date = disk.dates.get(String(args[0]));
    if (date !== undefined && typeof stat?.size === "bigint")
      Object.assign(stat, { birthtimeMs: date / 1_000_000n, birthtimeNs: date });
    if (disk.hasNoBirthDates && typeof stat?.size === "bigint")
      Object.assign(stat, { birthtimeMs: 0n, birthtimeNs: 0n });
    return stat;
  };
  return { ...real, lstatSync };
});

const MIB = 1024 * 1024;
const tempDirs: string[] = [];

afterEach(() => {
  disk.hasNoBirthDates = false;
  disk.dates.clear();
  Object.defineProperty(process, "platform", { value: platform });
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setUp(prepare: (at: (file: string) => string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-rewind-left-out-"));
  tempDirs.push(dir);
  const at = (file: string): string => path.join(dir, file);
  writeFileSync(at("a.txt"), "one\n");
  prepare(at);
  const store = createRewindCheckpointStore({ workspaceRoot: dir });
  const middleware = createRewindCheckpointMiddleware({ store, tools: [] });
  const context = { agent: { id: "chat" } } as never;
  const call = async (name: string, args: Record<string, unknown>, run: () => void) => {
    const request = { id: "call", name, arguments: args } as never;
    await middleware.beforeTool?.(request, context);
    run();
  };
  return {
    at,
    store,
    turn: async (): Promise<void> => {
      // Files from before the turn are told from those made in it by their dates.
      await new Promise((done) => setTimeout(done, 40));
      await middleware.beforeAgent?.({ agentId: "chat" } as never);
    },
    command: (run: () => void) => call("shell", { command: "a command" }, run),
    write: (file: string, text: string) =>
      call("file_write", { path: file }, () => writeFileSync(at(file), text)),
    rewind: (includeUnscoped = true) => store.restoreRewind(1, { includeUnscoped }),
    /** Every file with its size, and the text of a small one. */
    files: (): Record<string, string | number> =>
      Object.fromEntries(
        readdirSync(dir, { recursive: true, encoding: "utf8" })
          .filter((file) => statSync(at(file)).isFile())
          .map((file) => {
            const { size } = statSync(at(file));
            return [file, size > 100 ? size : readFileSync(at(file), "utf8")];
          }),
      ),
  };
}

function large(file: string, size: number): void {
  writeFileSync(file, "x");
  truncateSync(file, size);
}

describe("rewind in a folder that a checkpoint does not hold as a whole", () => {
  it("leaves files over the total alone, and names them in the preview and the answer", async () => {
    const w = setUp((at) => {
      for (let i = 10; i < 20; i += 1) large(at(`data${i}.bin`), 7 * MIB);
      writeFileSync(at("notes.txt"), "mine\n");
    });
    const before = w.files();
    await w.turn();
    await w.command(() => writeFileSync(w.at("a.txt"), "changed\n"));
    const changed = w.files();
    const preview = await w.store.previewRewind(1, { includeUnscoped: true });
    expect([preview.diff?.deleted, preview.diff?.keptNotHeld]).toEqual([[], ["data19.bin"]]);
    expect((await w.rewind()).diff).toEqual({ ...preview.diff, checkpointId: expect.anything() });
    expect(w.files()).toEqual(before);
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect(w.files()).toEqual(changed);
  });

  it("says how many files it leaves alone, and why, also before it restores", async () => {
    const w = setUp((at) => large(at("large.bin"), 9 * MIB));
    await w.turn();
    await w.command(() => writeFileSync(w.at("a.txt"), "changed\n"));
    const out: string[] = [];
    const command = createRewindSlashCommand<void>({
      io: {
        stdout: { write: (text: string) => out.push(text) > 0 },
        stderr: { write: () => true },
        personTyped: true,
      },
      json: false,
      workspaceRoot: path.dirname(w.at("a.txt")),
      checkpointStore: w.store,
      getHistory: () => [{ role: "user", content: "change it" }],
      afterRewind: async () => undefined,
    });
    for (const end of ["--dry-run", "--include-unscoped --dry-run", "--include-unscoped --yes"]) {
      await command.run(`/rewind 1 --files ${end}`, undefined as never);
      expect(out.splice(0).join("")).toContain(
        "Left as it is now (1; not in the checkpoint, which outside git takes up to 5,000 files, 8 MB each and 64 MB together): large.bin",
      );
    }
    expect(w.files()).toEqual({ "a.txt": "one\n", "large.bin": 9 * MIB });
  });

  it("writes with /redo only what /rewind changed", async () => {
    const w = setUp((at) => {
      for (let i = 10; i < 19; i += 1) large(at(`data${i}.bin`), 7 * MIB);
      writeFileSync(at("notes.txt"), `${"mine\n".repeat(MIB / 5)}`);
    });
    await w.turn();
    // With this file small, the backup of /rewind has room for the notes. With it large again, the next one has not.
    await w.command(() => writeFileSync(w.at("data10.bin"), "small\n"));
    expect((await w.rewind()).diff?.keptNotHeld).toEqual(["notes.txt"]);
    writeFileSync(w.at("notes.txt"), "by the person\n");
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect(w.files()).toMatchObject({
      "data10.bin": "small\n",
      "notes.txt": "by the person\n",
    });
  });

  it("takes back all that /rewind did where the disk does not tell when a file was made", async () => {
    disk.hasNoBirthDates = true;
    const w = setUp((at) => {
      large(at("large.bin"), 9 * MIB);
      writeFileSync(at("gone.txt"), "gone\n");
    });
    await w.turn();
    await w.command(() => {
      writeFileSync(w.at("a.txt"), "changed\n");
      rmSync(w.at("gone.txt"));
    });
    const changed = w.files();
    expect((await w.rewind()).diff?.added).toEqual(["gone.txt"]);
    expect(w.files()).toMatchObject({ "a.txt": "one\n", "gone.txt": "gone\n" });
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect(w.files()).toEqual(changed);
  });

  it("refuses /redo when a file that no snapshot holds came to a path it would write", async () => {
    const w = setUp((at) => {
      large(at("a.bin"), 7 * MIB);
      for (let i = 10; i < 17; i += 1) large(at(`data${i}.bin`), 7.5 * MIB);
      large(at("z.bin"), 7 * MIB);
    });
    await w.turn();
    await w.command(() => writeFileSync(w.at("a.bin"), "small\n"));
    expect((await w.rewind()).diff?.keptNotHeld).toEqual(["z.bin"]);
    renameSync(w.at("z.bin"), w.at("a.bin"));
    const mine = w.files();
    const redo = await w.store.redoLastRestore?.();
    expect([redo?.applied, redo?.error]).toEqual([
      false,
      "files changed since /rewind (a.bin); redo refused so that work is kept",
    ]);
    expect(w.files()).toEqual(mine);
  });

  it("does not count such a file as one that only the option takes back", async () => {
    const w = setUp((at) => large(at("large.bin"), 9 * MIB));
    await w.turn();
    await w.command(() => writeFileSync(w.at("a.txt"), "changed\n"));
    const { diff } = await w.store.previewRewind(1);
    expect([diff?.notRestoredByDefault, diff?.keptNotHeld]).toEqual([["a.txt"], ["large.bin"]]);
  });

  it.each(["moved.bin", "b.txt"])("leaves a large file that a command moved to %s", async (to) => {
    const w = setUp((at) => {
      large(at("large.bin"), 9 * MIB);
      writeFileSync(at("b.txt"), "two\n");
    });
    await w.turn();
    await w.command(() => renameSync(w.at("large.bin"), w.at(to)));
    await w.write("a.txt", "changed\n");
    const { diff } = await w.rewind();
    expect([diff?.keptNotHeld, diff?.goneNotHeld]).toEqual([[to], ["large.bin"]]);
    expect(w.files()).toEqual({ "a.txt": "one\n", "b.txt": "two\n", [to]: 9 * MIB });
  });

  it("takes back an edit that put a new file in the place of the old one", async () => {
    const w = setUp((at) => large(at("large.bin"), 9 * MIB));
    await w.turn();
    await w.command(() => {
      writeFileSync(w.at("a.tmp"), "changed\n");
      renameSync(w.at("a.tmp"), w.at("a.txt"));
    });
    expect((await w.rewind()).diff?.keptNotHeld).toEqual(["large.bin"]);
    expect(w.files()).toEqual({ "a.txt": "one\n", "large.bin": 9 * MIB });
  });

  it("names a large file that a command removed", async () => {
    const w = setUp((at) => large(at("large.bin"), 9 * MIB));
    await w.turn();
    await w.command(() => rmSync(w.at("large.bin")));
    const { applied, diff } = await w.rewind();
    expect([applied, diff?.keptNotHeld, diff?.goneNotHeld]).toEqual([
      false,
      undefined,
      ["large.bin"],
    ]);
  });

  it.each([undefined, "c.txt"])(
    "keeps the text of the file whose path a large one took, moved over %s",
    async (over) => {
      const w = setUp((at) => {
        large(at("large.bin"), 9 * MIB);
        if (over !== undefined) writeFileSync(at(over), "three\n");
        writeFileSync(at("b.txt"), "two\n");
      });
      await w.turn();
      await w.command(() => {
        renameSync(w.at("a.txt"), w.at("c.txt"));
        renameSync(w.at("large.bin"), w.at("a.txt"));
        writeFileSync(w.at("b.txt"), "changed\n");
        writeFileSync(w.at("output.txt"), "output\n");
      });
      const changed = w.files();
      const { diff } = await w.rewind();
      expect([diff?.keptNotHeld, diff?.keptOnlyCopies]).toEqual([["a.txt"], ["c.txt"]]);
      expect(w.files()).toEqual({ "a.txt": 9 * MIB, "b.txt": "two\n", "c.txt": "one\n" });
      expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
      expect(w.files()).toEqual(changed);
    },
  );

  // Windows does this by itself, for some seconds after the first file has gone.
  it.each(["only moved", "moved and written to", "a new file"])(
    "tells the file at a path from an earlier one where the disk gives it the date of that one: %s",
    async (kind) => {
      if (platform === "linux") Object.defineProperty(process, "platform", { value: "darwin" });
      const w = setUp((at) => large(at("large.bin"), 9 * MIB));
      const file = realpathSync(w.at("a.txt"));
      const { birthtimeNs } = statSync(file, { bigint: true });
      await w.turn();
      await w.command(() => {
        rmSync(file);
        if (kind === "a new file") writeFileSync(file, "new\n");
        else renameSync(w.at("large.bin"), file);
        if (kind === "moved and written to") appendFileSync(file, "more\n");
        disk.dates.set(file, birthtimeNs);
      });
      const changed = w.files();
      const { applied, diff } = await w.rewind();
      const isNew = kind === "a new file";
      expect([applied, diff?.keptNotHeld]).toEqual([isNew, [isNew ? "large.bin" : "a.txt"]]);
      expect(w.files()).toEqual(isNew ? { ...changed, "a.txt": "one\n" } : changed);
    },
  );

  it("knows a file that it holds again at another path, whatever date the disk gives it there", async () => {
    if (platform === "linux") Object.defineProperty(process, "platform", { value: "darwin" });
    const w = setUp((at) => {
      writeFileSync(at("b.txt"), "two\n");
      large(at("large.bin"), 9 * MIB);
    });
    const file = realpathSync(w.at("a.txt"));
    const { birthtimeNs } = statSync(file, { bigint: true });
    const before = w.files();
    await w.turn();
    await w.command(() => {
      renameSync(file, w.at("c.txt"));
      renameSync(w.at("b.txt"), file);
      disk.dates.set(file, birthtimeNs);
    });
    expect((await w.rewind()).diff?.keptNotHeld).toEqual(["large.bin"]);
    expect(w.files()).toEqual(before);
  });

  it.skipIf(process.platform === "win32").each(["a link", "a link to its folder", "a file"])(
    "restores the rest where %s took the place of a large file",
    async (kind) => {
      const w = setUp((at) => {
        mkdirSync(at("data"));
        large(at("data/large.bin"), 9 * MIB);
      });
      const other = mkdtempSync(path.join(tmpdir(), "omega-rewind-other-"));
      tempDirs.push(other);
      await w.turn();
      await w.command(() => {
        writeFileSync(w.at("a.txt"), "changed\n");
        const what = kind === "a link" ? "data/large.bin" : "data";
        renameSync(w.at(what), path.join(other, "moved"));
        if (kind === "a file") writeFileSync(w.at("data"), "x\n");
        else symlinkSync(path.join(other, "moved"), w.at(what));
      });
      const { applied, diff } = await w.rewind();
      expect([applied, diff?.goneNotHeld]).toEqual([true, ["data/large.bin"]]);
      expect(readFileSync(w.at("a.txt"), "utf8")).toBe("one\n");
      expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
      expect(readFileSync(w.at("a.txt"), "utf8")).toBe("changed\n");
    },
  );

  it("removes a large file that a command made, and /redo puts it back", async () => {
    const w = setUp(() => undefined);
    await w.turn();
    await w.command(() => large(w.at("output.bin"), 9 * MIB));
    expect((await w.rewind()).diff?.deleted).toEqual(["output.bin"]);
    expect(w.files()).toEqual({ "a.txt": "one\n" });
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect(w.files()).toEqual({ "a.txt": "one\n", "output.bin": 9 * MIB });
  });

  it.each([9, 3])("brings back a file of %i MB that a file tool made", async (size) => {
    const w = setUp((at) => {
      for (let i = 0; i < 9; i += 1) large(at(`data${i}.bin`), 7 * MIB);
    });
    await w.turn();
    await w.write("new.bin", "x".repeat(size * MIB));
    const made = w.files();
    expect((await w.rewind(false)).diff?.deleted).toEqual(["new.bin"]);
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect(w.files()).toEqual(made);
  });

  it("removes only what a file tool made where there are more files than a checkpoint takes", async () => {
    const w = setUp((at) => {
      for (let i = 0; i < 5_050; i += 1) writeFileSync(at(`f${10_000 + i}.txt`), `${i}\n`);
    });
    const before = w.files();
    await w.turn();
    await w.command(() => {
      for (let i = 0; i < 100; i += 1) rmSync(w.at(`f${10_000 + i}.txt`));
      writeFileSync(w.at("b-output.txt"), "output\n");
    });
    await w.write("b-new.txt", "written\n");
    await w.write("z-new.txt", "written\n");
    const changed = w.files();
    const { diff } = await w.rewind();
    expect(diff?.deleted).toEqual(["b-new.txt", "z-new.txt"]);
    expect(diff?.keptNotHeld).toContain("b-output.txt");
    expect(w.files()).toEqual({ ...before, "b-output.txt": "output\n" });

    // A file of the person at a path that /rewind emptied: /redo must not write over it.
    writeFileSync(w.at("b-new.txt"), "by the person\n");
    expect((await w.store.redoLastRestore?.())?.applied).toBe(false);
    expect(readFileSync(w.at("b-new.txt"), "utf8")).toBe("by the person\n");
    rmSync(w.at("b-new.txt"));
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect(w.files()).toEqual(changed);
  }, 60_000);

  it("takes back with /redo what /rewind put behind the files that a checkpoint takes", async () => {
    const w = setUp((at) => {
      for (let i = 0; i < 4_998; i += 1) writeFileSync(at(`f${10_000 + i}.txt`), `${i}\n`);
      writeFileSync(at("z.txt"), "last\n");
    });
    await w.turn();
    await w.command(() => {
      rmSync(w.at("f10000.txt"));
      rmSync(w.at("z.txt"));
      writeFileSync(w.at("b-output.txt"), "output\n");
    });
    const changed = w.files();
    expect((await w.rewind()).diff?.added).toEqual(["f10000.txt", "z.txt"]);
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect(w.files()).toEqual(changed);
  }, 60_000);

  it("leaves a file that it did not see, where a command moved it over one that it holds", async () => {
    const w = setUp((at) => {
      for (let i = 0; i < 5_000; i += 1) writeFileSync(at(`f${10_000 + i}.txt`), `${i}\n`);
      writeFileSync(at("notes.txt"), "mine\n");
    });
    await w.turn();
    await w.command(() => renameSync(w.at("notes.txt"), w.at("a.txt")));
    await w.write("f10000.txt", "changed\n");
    expect((await w.rewind()).diff?.keptNotHeld).toEqual(["a.txt"]);
    expect([w.files()["a.txt"], w.files()["f10000.txt"]]).toEqual(["mine\n", "0\n"]);
  }, 60_000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves files of a folder that could not be read at the checkpoint",
    async () => {
      const w = setUp((at) => {
        mkdirSync(at("closed"));
        writeFileSync(at("closed/notes.txt"), "mine\n");
        chmodSync(at("closed"), 0o000);
      });
      await w.turn();
      await w.command(() => {
        chmodSync(w.at("closed"), 0o755);
        writeFileSync(w.at("output.txt"), "output\n");
      });
      const { diff } = await w.rewind();
      expect([diff?.deleted, diff?.keptNotHeld]).toEqual([["output.txt"], ["closed/notes.txt"]]);
      expect(existsSync(w.at("closed/notes.txt"))).toBe(true);
    },
  );
});

describe("rewind where a file came from outside the folder", () => {
  const setUpOutside = () => {
    const w = setUp((at) => writeFileSync(at("b.txt"), "two\n"));
    const outside = mkdtempSync(path.join(tmpdir(), "omega-rewind-outside-"));
    tempDirs.push(outside);
    writeFileSync(path.join(outside, "u1.txt"), "two\n");
    writeFileSync(path.join(outside, "u2.txt"), "mine\n");
    const moveIn = (from: string, to: string) =>
      w.command(() => renameSync(path.join(outside, from), w.at(to)));
    return { ...w, moveIn };
  };

  it("keeps a copy of the last one, also when a file tool changed an earlier one at that path", async () => {
    const w = setUpOutside();
    await w.turn();
    await w.moveIn("u1.txt", "b.txt");
    await w.write("b.txt", "edited\n");
    await w.moveIn("u2.txt", "b.txt");
    const { diff, copies } = await w.rewind();
    expect(diff?.copiedFirst).toEqual(["b.txt"]);
    expect(readFileSync(w.at(copies?.[0]?.copy ?? ""), "utf8")).toBe("mine\n");
    expect(readFileSync(w.at("b.txt"), "utf8")).toBe("two\n");
  });

  // Windows gives the file these dates by itself, for some seconds after the first one has gone.
  it.each(["b.txt", "new.txt"])(
    "keeps its text where the disk gives it the date of the one before it at %s",
    async (name) => {
      if (platform === "linux") Object.defineProperty(process, "platform", { value: "darwin" });
      const w = setUpOutside();
      await w.turn();
      if (name === "new.txt") await w.write(name, "made by a tool\n");
      const file = realpathSync(w.at(name));
      disk.dates.set(file, statSync(file, { bigint: true }).birthtimeNs);
      await w.moveIn("u2.txt", name);
      const { diff, copies } = await w.rewind();
      const isNew = name === "new.txt";
      expect([diff?.keptOnlyCopies, diff?.copiedFirst]).toEqual(
        isNew ? [[name], undefined] : [undefined, [name]],
      );
      const kept = w.at(isNew ? name : (copies?.[0]?.copy ?? ""));
      expect(readFileSync(kept, "utf8")).toBe("mine\n");
      expect(readFileSync(w.at("b.txt"), "utf8")).toBe("two\n");
    },
  );
});
