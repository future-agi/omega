// `/rewind` after a shell command moved, copied or made a file and a file tool then edited it.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRewindCheckpointMiddleware,
  createRewindCheckpointStore,
  type RewindRestoreResult,
} from "./rewind-checkpoints.js";
import { createRewindSlashCommand } from "./rewind-surface.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setUp(kind: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-rewind-command-"));
  tempDirs.push(dir);
  const at = (file: string): string => path.join(dir, file);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.email=test@example.com", "-c", "user.name=Omega Test", ...args],
      { cwd: dir },
    );
  writeFileSync(at("a.txt"), "one\n");
  writeFileSync(at("b.txt"), "two\n");
  if (kind === "git") {
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "seed");
  }
  const store = createRewindCheckpointStore({ workspaceRoot: dir });
  const middleware = createRewindCheckpointMiddleware({ store, tools: [] });
  const context = { agent: { id: "chat" } } as never;
  const call = async (
    name: string,
    args: Record<string, unknown>,
    run: () => void,
  ): Promise<void> => {
    const request = { id: "call", name, arguments: args } as never;
    await middleware.beforeTool?.(request, context);
    await middleware.wrapToolCall?.(
      request,
      async () => {
        run();
        return { id: "call", name, ok: true, content: { moved: true } };
      },
      context,
    );
  };
  return {
    dir,
    store,
    turn: async (): Promise<void> => {
      // Files from before the turn are told from those made in it by their dates.
      await new Promise((done) => setTimeout(done, 40));
      await middleware.beforeAgent?.({ agentId: "chat" } as never);
    },
    shell: (command: string) =>
      call("shell", { command }, () => {
        execFileSync("sh", ["-c", command], { cwd: dir });
      }),
    edit: (file: string) =>
      call("edit_file", { path: file }, () =>
        writeFileSync(at(file), `${readFileSync(at(file), "utf8")}edited\n`),
      ),
    move: (from: string, to: string) =>
      call("file_move", { from, to, overwrite: true }, () => renameSync(at(from), at(to))),
    create: (file: string) =>
      call("file_write", { path: file }, () => {
        mkdirSync(path.dirname(at(file)), { recursive: true });
        writeFileSync(at(file), "written\n");
      }),
    remove: (file: string) => call("file_delete", { path: file }, () => rmSync(at(file))),
    read: (file: string): string | undefined =>
      existsSync(at(file)) ? readFileSync(at(file), "utf8") : undefined,
    files: (): Record<string, string> =>
      Object.fromEntries(
        readdirSync(dir)
          .filter((file) => file !== ".git" && file !== ".omega")
          .map((file) => [file, readFileSync(at(file), "utf8")]),
      ),
    rewind: (turns: number, includeUnscoped = false): Promise<RewindRestoreResult> =>
      store.restoreRewind(turns, { includeUnscoped }),
  };
}

describe.skipIf(process.platform === "win32").each(["git", "plain"])(
  "rewind in a %s workspace after a shell command",
  (kind) => {
    const moves = kind === "git" ? ["mv a.txt c.txt", "git mv a.txt c.txt"] : ["mv a.txt c.txt"];
    const cases = moves.flatMap((command) =>
      [false, true].flatMap((unscoped) => [1, 2].map((turns) => ({ command, unscoped, turns }))),
    );

    it.each(cases)(
      "keeps and names a moved file that a tool edited: $command, every change: $unscoped, turns: $turns",
      async ({ command, unscoped, turns }) => {
        const w = setUp(kind);
        await w.turn();
        await w.shell(command);
        if (turns === 2) await w.turn();
        await w.edit("c.txt");
        const before = w.files();
        const result = await w.rewind(turns, unscoped);
        expect(result.diff?.keptNotInCheckpoint).toEqual(["c.txt"]);
        expect(result.diff?.deleted).toEqual([]);
        expect(w.read("c.txt")).toBe("one\nedited\n");
        // What the list says of a.txt holds: --include-unscoped brings it back.
        expect(result.diff?.notRestoredByDefault).toEqual(unscoped ? [] : ["a.txt"]);
        expect(w.read("a.txt")).toBe(unscoped ? "one\n" : undefined);
        if (!result.applied) return;
        expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
        expect(w.files()).toEqual(before);
      },
    );

    it.each(["cp a.txt c.txt", "echo made > c.txt"])(
      "keeps and names a file a command made and a tool edited: %s",
      async (command) => {
        const w = setUp(kind);
        await w.turn();
        await w.shell(command);
        await w.edit("c.txt");
        await w.edit("b.txt");
        const before = w.files();
        const result = await w.rewind(1);
        expect(result.diff?.keptNotInCheckpoint).toEqual(["c.txt"]);
        expect(w.files()).toEqual({ ...before, "b.txt": "two\n" });
        expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
        expect(w.files()).toEqual(before);
      },
    );

    it.each(["c.txt", "b.txt"])(
      "keeps and names %s with the only copy of a text whose old path a move took",
      async (target) => {
        const w = setUp(kind);
        writeFileSync(path.join(w.dir, "x.txt"), "three\n");
        await w.turn();
        await w.shell(`mv a.txt ${target}`);
        await w.move("x.txt", "a.txt");
        await w.create("d.txt");
        await w.shell("cp a.txt e.txt; echo made > f.txt");
        const before = w.files();
        const result = await w.rewind(1, true);
        // Only here is the text of f.txt, and a.txt keeps the text of e.txt.
        expect(result.diff?.keptOnlyCopies).toEqual([target, "f.txt"]);
        expect(result.diff?.overwrittenByMoves).toEqual(["a.txt"]);
        expect(result.diff?.deleted).toEqual(["d.txt", "e.txt"]);
        // The checkpoint of a plain folder also puts x.txt back.
        delete before["d.txt"];
        delete before["e.txt"];
        expect(w.files()).toMatchObject(before);
        expect(w.read(target)).toBe("one\n");
        expect(w.read("d.txt")).toBeUndefined();
      },
    );

    // Each file takes the path of the one before, in both orders of names.
    it.each([
      ["mv b.txt z.txt; mv a.txt b.txt", "a.txt", ["b.txt", "z.txt"]],
      ["mv b.txt 0.txt; mv a.txt b.txt", "a.txt", ["0.txt", "b.txt"]],
      ["mv c.txt z.txt; mv b.txt c.txt; mv a.txt b.txt", "a.txt", ["b.txt", "c.txt", "z.txt"]],
      ["mv a.txt 0.txt; mv b.txt a.txt; mv c.txt b.txt", "c.txt", ["0.txt", "a.txt", "b.txt"]],
    ])("keeps every text: %s, then a move to %s", async (shell, taken, kept) => {
      const w = setUp(kind);
      writeFileSync(path.join(w.dir, "c.txt"), "three\n");
      writeFileSync(path.join(w.dir, "x.txt"), "four\n");
      if (kind === "git") execFileSync("git", ["add", "."], { cwd: w.dir });
      await w.turn();
      await w.shell(shell);
      await w.move("x.txt", taken);
      const before = w.files();
      const result = await w.rewind(1, true);
      expect(result.diff?.keptOnlyCopies).toEqual(kept);
      expect(result.diff?.deleted).toEqual([]);
      expect(w.files()).toMatchObject(before);
    });

    it("restores the rest when a folder of a moved path is a file now", async () => {
      const w = setUp(kind);
      await w.turn();
      await w.edit("b.txt");
      mkdirSync(path.join(w.dir, "d"));
      writeFileSync(path.join(w.dir, "d/run"), "run\n");
      await w.move("d/run", "run2");
      await w.shell("rmdir d");
      await w.create("d");
      const result = await w.rewind(1);
      expect(result.error).toBeUndefined();
      expect(w.files()).toEqual({ "a.txt": "one\n", "b.txt": "two\n", run2: "run\n" });
    });

    it("still removes a file that a tool made new, in the same turn or an earlier one, and again after /redo", async () => {
      const w = setUp(kind);
      await w.turn();
      await w.create("new.txt");
      await w.edit("new.txt");
      await w.turn();
      await w.shell("true");
      await w.edit("new.txt");
      for (const _ of ["first", "after /redo"]) {
        const result = await w.rewind(2);
        expect(result.diff?.deleted).toEqual(["new.txt"]);
        expect(result.diff?.keptNotInCheckpoint).toBeUndefined();
        expect(w.files()).toEqual({ "a.txt": "one\n", "b.txt": "two\n" });
        expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
      }
    });

    it("names --include-unscoped to a person only where it still works", async () => {
      const w = setUp(kind);
      await w.turn();
      await w.shell("mv a.txt c.txt");
      await w.edit("c.txt");
      const out: string[] = [];
      const command = createRewindSlashCommand<void>({
        io: { stdout: { write: (text: string) => out.push(text) > 0 }, personTyped: true },
        json: false,
        workspaceRoot: w.dir,
        checkpointStore: w.store,
        getHistory: () => [{ role: "user", content: "move it" }],
        afterRewind: async () => undefined,
      });
      await command.run("/rewind 1 --both --dry-run", undefined as never);
      await command.run("/rewind 1 --files --yes", undefined as never);
      for (const text of out) expect(text).toMatch(/--include-unscoped reverts them too\): a\.txt/);
      await command.run("/rewind 1 --files --include-unscoped --yes", undefined as never);
      expect(w.files()).toEqual({ "a.txt": "one\n", "b.txt": "two\n", "c.txt": "one\nedited\n" });
      await w.turn();
      await w.shell("rm a.txt");
      await command.run("/rewind 1 --both --yes", undefined as never);
      expect(out.at(-1)).toContain("Not restored (1; these may be your own edits): a.txt");
      expect(out.at(-1)).not.toContain("--include-unscoped");
    });

    it("keeps a moved file at a path where /rewind removed a file of a tool before", async () => {
      const w = setUp(kind);
      await w.turn();
      await w.create("c.txt");
      expect((await w.store.restoreRewind(1)).applied).toBe(true);
      await w.turn();
      await w.shell("mv a.txt c.txt");
      await w.edit("c.txt");
      const result = await w.rewind(2);
      expect(result.diff?.keptNotInCheckpoint).toEqual(["c.txt"]);
      expect(w.read("c.txt")).toBe("one\nedited\n");
    });

    it.each([
      ["the move before the edit", false, false],
      ["the edit before the move", true, false],
      ["the move before the edit, every change", false, true],
    ])(
      "brings a file back when it takes back the one a command put over: %s",
      async (_, isEditFirst, unscoped) => {
        const w = setUp(kind);
        await w.turn();
        if (isEditFirst) await w.edit("b.txt");
        await w.shell("mv a.txt b.txt");
        if (!isEditFirst) await w.edit("b.txt");
        const before = w.files();
        const result = await w.rewind(1, unscoped);
        expect(result.diff).toMatchObject({ added: ["a.txt"], modified: ["b.txt"] });
        expect(result.diff?.notRestoredByDefault).toEqual([]);
        expect(w.files()).toEqual({ "a.txt": "one\n", "b.txt": "two\n" });
        expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
        expect(w.files()).toEqual(before);
      },
    );

    it("leaves a file away that a person or a command removed", async () => {
      const w = setUp(kind);
      await w.turn();
      await w.shell("rm a.txt");
      await w.edit("b.txt");
      const result = await w.rewind(1);
      expect(result.diff?.notRestoredByDefault).toEqual(["a.txt"]);
      expect(w.files()).toEqual({ "b.txt": "two\n" });
    });

    it("puts a removed file back with /redo that was there before the chat, and leaves it the person's", async () => {
      const w = setUp(kind);
      writeFileSync(path.join(w.dir, "notes.txt"), "mine\n");
      await w.turn();
      await w.shell("rm notes.txt");
      await w.turn();
      await w.shell("echo new > notes.txt");
      const before = w.files();
      expect((await w.store.restoreRewind(1, { includeUnscoped: true })).applied).toBe(true);
      expect(w.files()["notes.txt"]).toBeUndefined();
      expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
      expect(w.files()).toEqual(before);

      await w.turn();
      await w.edit("b.txt");
      writeFileSync(path.join(w.dir, "notes.txt"), "written by the person\n");
      await w.store.restoreRewind(1);
      expect(w.files()["notes.txt"]).toBe("written by the person\n");
    });

    it.skipIf(process.getuid?.() === 0)(
      "keeps a moved file that could not be read when a tool named it",
      async () => {
        const w = setUp(kind);
        await w.turn();
        await w.shell("mv a.txt c.txt && chmod 000 c.txt");
        await expect(w.edit("c.txt")).rejects.toThrow("EACCES");
        await w.shell("chmod 644 c.txt");
        await w.rewind(1);
        expect(w.read("c.txt")).toBe("one\n");
      },
    );

    const copyOf = (w: ReturnType<typeof setUp>, result: RewindRestoreResult): string[] =>
      (result.copies ?? []).map(
        ({ path: file, copy }) => `${file}: ${readFileSync(path.join(w.dir, copy), "utf8")}`,
      );

    it.each([false, true])(
      "keeps a file that a command moved to where a tool had removed one (option %s)",
      async (unscoped) => {
        const w = setUp(kind);
        await w.turn();
        await w.remove("b.txt");
        await w.turn();
        await w.shell("mv a.txt b.txt && echo new > a.txt");
        const before = w.files();
        const result = await w.rewind(1, unscoped);
        // With the option a.txt has its old text again, so nothing is lost with b.txt.
        expect(w.files()).toEqual(unscoped ? { "a.txt": "one\n" } : before);
        if (!unscoped) expect(result.diff?.keptOnlyCopies).toEqual(["b.txt"]);
      },
    );

    it.each([false, true])(
      "copies a file that was there before the chat and moved over another one (option %s)",
      async (unscoped) => {
        const w = setUp(kind);
        writeFileSync(path.join(w.dir, "notes.txt"), "mine\n");
        await w.turn();
        await w.create("b.txt");
        await w.shell("mv notes.txt b.txt");
        const before = w.files();
        const isBack = kind === "plain";
        const preview = await w.store.previewRewind(1, { includeUnscoped: unscoped });
        const result = await w.rewind(1, unscoped);
        expect(preview.diff).toEqual(result.diff);
        expect(w.read("b.txt")).toBe("two\n");
        expect(w.read("notes.txt")).toBe(isBack ? "mine\n" : undefined);
        expect(copyOf(w, result)).toEqual(isBack ? [] : ["b.txt: mine\n"]);
        expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
        expect(w.files()).toEqual(before);
      },
    );

    it("copies a file that the person moved over one a tool had written, and one a tool then edited", async () => {
      const w = setUp(kind);
      await w.turn();
      await w.create("b.txt");
      renameSync(path.join(w.dir, "a.txt"), path.join(w.dir, "b.txt"));
      writeFileSync(path.join(w.dir, "a.txt"), "new\n");
      const result = await w.rewind(1);
      expect(w.files()).toEqual({ "a.txt": "new\n", "b.txt": "two\n" });
      expect(copyOf(w, result)).toEqual(["b.txt: one\n"]);

      await w.turn();
      await w.shell("mv a.txt b.txt && echo newer > a.txt");
      await w.edit("b.txt");
      expect(copyOf(w, await w.rewind(1))).toEqual(["b.txt: new\nedited\n"]);
    });

    it("leaves a moved untracked file with the option, and still removes what a command made", async () => {
      const w = setUp(kind);
      writeFileSync(path.join(w.dir, "notes.txt"), "mine\n");
      await w.turn();
      await w.shell("mv notes.txt moved.txt && echo output > made.txt");
      const result = await w.rewind(1, true);
      expect(w.read("made.txt")).toBeUndefined();
      expect(w.read(kind === "git" ? "moved.txt" : "notes.txt")).toBe("mine\n");
      expect(result.diff?.keptOnlyCopies).toEqual(kind === "git" ? ["moved.txt"] : undefined);
    });

    it("makes no copy of what file tools and commands wrote in place", async () => {
      const w = setUp(kind);
      await w.turn();
      await w.edit("a.txt");
      await w.shell("echo more >> a.txt; echo x > b.txt; echo y > c.txt");
      const result = await w.rewind(1, true);
      expect(w.files()).toEqual({ "a.txt": "one\n", "b.txt": "two\n" });
      expect([result.diff?.copiedFirst, result.diff?.keptOnlyCopies]).toEqual([
        undefined,
        undefined,
      ]);
      expect(existsSync(path.join(w.dir, ".omega"))).toBe(false);
    });

    it("names /redo, and the option after --files, which keeps the checkpoint", async () => {
      const redo = "/redo puts back the files this /rewind modified or removed.";
      for (const isPerson of [true, false]) {
        for (const mode of ["--files", "--both"]) {
          const w = setUp(kind);
          await w.turn();
          await w.shell("rm a.txt");
          await w.edit("b.txt");
          const [out, err]: [string[], string[]] = [[], []];
          const command = createRewindSlashCommand<void>({
            io: {
              stdout: { write: (text: string) => out.push(text) > 0 },
              stderr: { write: (text: string) => err.push(text) > 0 },
              personTyped: isPerson,
            },
            json: false,
            workspaceRoot: w.dir,
            checkpointStore: w.store,
            getHistory: () => [{ role: "user", content: "remove it" }],
            afterRewind: async () => undefined,
          });
          await command.run(`/rewind 1 ${mode} --yes`, undefined as never);
          expect(out[0]?.includes(redo)).toBe(isPerson);
          expect(err).toEqual(isPerson ? [] : [`${redo}\n`]);
          // A script reads the list as before.
          expect(out[0]?.includes("--include-unscoped reverts them too): a.txt")).toBe(
            !isPerson || mode === "--files",
          );
          if (mode === "--both") continue;
          await command.run("/rewind 1 --files --include-unscoped --yes", undefined as never);
          expect(w.files()).toEqual({ "a.txt": "one\n", "b.txt": "two\n" });
        }
      }
    }, 30_000); // four cases with git

    it.each([
      ["mv a.txt c.txt; mv n.txt a.txt", "b.txt", "n.txt"],
      ["mv a.txt c.txt; mv b.txt a.txt", "n.txt", "b.txt"],
      ["mv n.txt c.txt", "b.txt", "n.txt"],
    ])("loses no text of the checkpoint: %s, then %s to %s", async (shell, from, to) => {
      const w = setUp(kind);
      writeFileSync(path.join(w.dir, "n.txt"), "my notes\n");
      await w.turn();
      await w.shell(shell);
      await w.move(from, to);
      await w.rewind(1, true);
      // In a git folder the checkpoint does not hold n.txt, which git did not know.
      const texts = Object.values(w.files());
      expect(texts).toEqual(expect.arrayContaining(["one\n", "two\n"]));
      if (kind === "plain" || !shell.includes("mv n.txt a.txt"))
        expect(texts).toContain("my notes\n");
    });

    it("says so on every surface, and a script with --yes is not asked", async () => {
      for (const reader of ["person", "script", "json"]) {
        for (const mode of ["--files", "--both"]) {
          const w = setUp(kind);
          await w.turn();
          await w.shell("mv a.txt c.txt");
          await w.edit("c.txt");
          await w.edit("b.txt");
          const [out, err]: [string[], string[]] = [[], []];
          const command = createRewindSlashCommand<void>({
            io: {
              stdout: { write: (text: string) => out.push(text) > 0 },
              stderr: { write: (text: string) => err.push(text) > 0 },
              personTyped: reader === "person",
            },
            json: reader === "json",
            workspaceRoot: w.dir,
            checkpointStore: w.store,
            getHistory: () => [{ role: "user", content: "move it" }],
            afterRewind: async () => undefined,
          });
          await command.run(`/rewind 1 ${mode} --yes`, undefined as never);
          const redo = "/redo puts back the files this /rewind modified or removed.";
          const line =
            "Not removed (1; already on disk when Omega's file tools first used it, and not in the checkpoint): c.txt";
          expect(out).toHaveLength(1);
          expect(out[0]).not.toContain("needs-confirmation");
          expect(out[0]?.includes(line)).toBe(reader === "person");
          expect(err).toEqual(reader === "script" ? [`${line}\n`, `${redo}\n`] : []);
          if (reader === "json")
            expect(JSON.parse(out[0] ?? "").rewind.diff).toMatchObject({
              keptNotInCheckpoint: ["c.txt"],
              notRestoredByDefault: ["a.txt"],
            });
          else
            expect(out[0]).toMatch(
              reader === "person" && mode === "--both"
                ? /Not restored \(1; these may be your own edits\): a\.txt/
                : /Not restored by default \(1;.*--include-unscoped reverts them too\): a\.txt/,
            );
          if (mode === "--both") continue;
          // What a script reads there holds after --files, which keeps the checkpoint.
          await command.run("/rewind 1 --files --include-unscoped --yes", undefined as never);
          expect(w.files()).toEqual({
            "a.txt": "one\n",
            "b.txt": "two\n",
            "c.txt": "one\nedited\n",
          });
        }
      }
    });
  },
);
