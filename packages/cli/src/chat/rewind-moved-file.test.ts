// `/rewind --files` and `--both` name the files file_move moved, and never remove or overwrite one of them.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCorePersonalTools, LocalSandbox, ToolRegistry, type ToolResult } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createRewindSlashCommand } from "./rewind-surface.js";
import type { ChatConfirmRequest } from "./types.js";
import {
  createRewindCheckpointMiddleware,
  createRewindCheckpointStore,
  type RewindRestoreResult,
} from "./rewind-checkpoints.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const KINDS = ["git", "plain"] as const;

function setUp(kind: (typeof KINDS)[number]) {
  const dir = mkdtempSync(path.join(tmpdir(), `omega-rewind-move-${kind}-`));
  tempDirs.push(dir);
  const at = (file: string): string => path.join(dir, file);
  const write = (file: string, content: string): void => {
    mkdirSync(path.dirname(at(file)), { recursive: true });
    writeFileSync(at(file), content);
  };
  write("a.txt", "one\n");
  write("b.txt", "two\n");
  write("mine.txt", "mine\n");
  write("lib/x.txt", "x\n");
  write("lib/deep/y.txt", "y\n");
  if (kind === "git") {
    write(".gitignore", "secret.env\n");
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.email=test@example.com", "-c", "user.name=Omega Test", ...args],
        { cwd: dir },
      );
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "seed");
  }
  const store = createRewindCheckpointStore({ workspaceRoot: dir });
  const middleware = createRewindCheckpointMiddleware({ store, tools: [] });
  const context = { agent: { id: "chat" } } as never;
  /** One call through the middleware, as the runtime makes it. `denied` is a call the person refused: the tool never runs. */
  const call = async (
    name: string,
    args: Record<string, unknown>,
    run: () => unknown,
    denied = false,
  ): Promise<ToolResult | undefined> => {
    const request = { id: "call", name, arguments: args } as never;
    await middleware.beforeTool?.(request, context);
    if (denied) return undefined;
    return middleware.wrapToolCall?.(
      request,
      async () =>
        ((await run()) as ToolResult | undefined) ?? { id: "call", name, ok: true, content: {} },
      context,
    );
  };
  const registry = new ToolRegistry();
  for (const tool of createCorePersonalTools()) registry.register(tool);
  const sandbox = new LocalSandbox(dir);
  const move = async (args: {
    from: string;
    to: string;
    overwrite?: boolean;
    copy?: boolean;
  }): Promise<boolean> => {
    const result = await call("file_move", args, () =>
      registry.execute(
        "file_move",
        { ...args, callId: "call" } as never,
        {
          agent: { id: "chat" },
          sandbox,
          runId: "run",
          traceId: "trace",
          sessionId: "session",
        } as never,
      ),
    );
    return result?.ok === true;
  };
  return {
    dir,
    at,
    write,
    store,
    turn: async (): Promise<void> => {
      await middleware.beforeAgent?.({ agentId: "chat" } as never);
    },
    edit: (file: string, content: string) =>
      call("edit_file", { path: file }, () => write(file, content)),
    move: async (from: string, to: string) =>
      expect(await move({ from, to, overwrite: true })).toBe(true),
    copy: async (from: string, to: string) =>
      expect(await move({ from, to, copy: true })).toBe(true),
    refusedMove: async (from: string, to: string) => expect(await move({ from, to })).toBe(false),
    remove: (file: string) => call("file_delete", { path: file }, () => rmSync(at(file))),
    call,
    read: (file: string): string | undefined =>
      existsSync(at(file)) ? readFileSync(at(file), "utf8") : undefined,
    rewind: (
      options: { readonly turns?: number; readonly includeUnscoped?: boolean } = {},
    ): Promise<RewindRestoreResult> =>
      store.restoreRewind(options.turns ?? 1, {
        includeUnscoped: options.includeUnscoped === true,
      }),
  };
}

const moved = (result: RewindRestoreResult): string[] =>
  (result.diff?.movesNotUndone ?? []).map(
    ({ from, to, copy }) => `${from} -> ${to}${copy ? " (copy)" : ""}`,
  );

describe.each(KINDS)("rewind and file_move in a %s workspace", (kind) => {
  it.each([false, true])(
    "names a moved file with both paths and leaves it (every change included: %s)",
    async (includeUnscoped) => {
      const w = setUp(kind);
      await w.turn();
      await w.edit("b.txt", "changed\n");
      await w.move("a.txt", "c.txt");
      const result = await w.rewind({ includeUnscoped });
      expect(moved(result)).toEqual(["a.txt -> c.txt"]);
      expect([w.read("b.txt"), w.read("c.txt")]).toEqual(["two\n", "one\n"]);
      expect(w.read("a.txt")).toBe(includeUnscoped ? "one\n" : undefined);
      if (!includeUnscoped) expect(result.diff?.notRestoredByDefault).toEqual(["a.txt", "c.txt"]);
    },
  );

  it("puts an edited file back at its old path, and leaves and names the moved one", async () => {
    const w = setUp(kind);
    await w.turn();
    await w.edit("a.txt", "one, longer\n");
    await w.move("a.txt", "c.txt");
    const result = await w.rewind();
    expect(moved(result)).toEqual(["a.txt -> c.txt"]);
    expect([w.read("a.txt"), w.read("c.txt")]).toEqual(["one\n", "one, longer\n"]);
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect([w.read("a.txt"), w.read("c.txt")]).toEqual([undefined, "one, longer\n"]);
  });

  it("leaves a moved file that a tool edited afterwards, also one that replaced another file", async () => {
    const w = setUp(kind);
    w.write("idea.md", "my idea\n");
    await w.turn();
    await w.edit("b.txt", "changed\n");
    await w.move("a.txt", "c.txt");
    await w.edit("c.txt", "one, longer\n");
    await w.turn();
    await w.move("idea.md", "b.txt");
    await w.edit("b.txt", "my idea, longer\n");
    const result = await w.rewind({ turns: 2 });
    expect(moved(result)).toEqual(["a.txt -> c.txt", "idea.md -> b.txt"]);
    expect(result.diff?.overwrittenByMoves).toEqual(["b.txt"]);
    expect([w.read("b.txt"), w.read("c.txt")]).toEqual(["my idea, longer\n", "one, longer\n"]);
  });

  it("names a file once after two moves, a copy, and a folder with what was moved into it", async () => {
    const w = setUp(kind);
    await w.turn();
    await w.move("a.txt", "c.txt");
    await w.turn();
    await w.move("c.txt", "d.txt");
    await w.copy("b.txt", "copy.txt");
    await w.move("mine.txt", "lib/mine.txt");
    await w.move("lib", "src/lib");
    await w.edit("src/lib/x.txt", "changed\n");
    const last = await w.store.previewRewind(1);
    expect(moved(last).sort()).toEqual([
      "b.txt -> copy.txt (copy)",
      "c.txt -> d.txt",
      "lib/ -> src/lib/",
      "mine.txt -> src/lib/mine.txt",
    ]);
    const result = await w.rewind({ turns: 2 });
    expect(moved(result)).toContain("a.txt -> d.txt");
    expect(result.diff?.keptAtMovedPaths).toEqual(["src/lib/x.txt"]);
    expect(result.diff?.overwrittenByMoves).toBeUndefined();
    expect([w.read("copy.txt"), w.read("d.txt"), w.read("src/lib/x.txt")]).toEqual([
      "two\n",
      "one\n",
      "changed\n",
    ]);
  });

  it("leaves a new file at the old path, and a file that was moved away and back, and names both", async () => {
    const w = setUp(kind);
    await w.turn();
    await w.edit("a.txt", "one, longer\n");
    await w.move("a.txt", "c.txt");
    w.write("a.txt", "my new a\n");
    await w.edit("b.txt", "two, longer\n");
    await w.move("b.txt", "t1");
    await w.move("t1", "b.txt");
    const result = await w.rewind({ includeUnscoped: true });
    expect(moved(result)).toEqual(["a.txt -> c.txt"]);
    expect(result.diff?.keptAtMovedPaths).toEqual(["a.txt", "b.txt"]);
    expect([w.read("a.txt"), w.read("b.txt")]).toEqual(["my new a\n", "two, longer\n"]);
  });

  it("names an overwritten file, also when what replaced it moved on", async () => {
    const w = setUp(kind);
    await w.turn();
    await w.move("a.txt", "b.txt");
    const preview = await w.store.previewRewind(1);
    expect(preview.diff?.overwrittenByMoves).toEqual(["b.txt"]);
    await w.move("b.txt", "d.txt");
    const result = await w.rewind();
    expect(moved(result)).toEqual(["a.txt -> d.txt"]);
    expect(result.diff?.overwrittenByMoves).toEqual(["b.txt"]);
    const all = await w.rewind({ includeUnscoped: true });
    expect(all.diff?.overwrittenByMoves).toBeUndefined();
    expect([w.read("b.txt"), w.read("d.txt")]).toEqual(["two\n", "one\n"]);
  });

  it("names a file that was deleted before another one moved to its path, but not two that changed places", async () => {
    const w = setUp(kind);
    await w.turn();
    await w.remove("b.txt");
    await w.move("a.txt", "b.txt");
    await w.move("mine.txt", "t1");
    await w.move("lib/x.txt", "mine.txt");
    await w.move("t1", "lib/x.txt");
    const result = await w.rewind();
    expect(moved(result).sort()).toEqual([
      "a.txt -> b.txt",
      "lib/x.txt -> mine.txt",
      "mine.txt -> lib/x.txt",
    ]);
    expect(result.diff?.overwrittenByMoves).toEqual(["b.txt"]);
    expect([w.read("b.txt"), w.read("mine.txt"), w.read("lib/x.txt")]).toEqual([
      "one\n",
      "x\n",
      "mine\n",
    ]);
  });

  it("names each new or changed file in a moved folder, and not those that only came with it", async () => {
    const w = setUp(kind);
    await w.turn();
    await w.move("lib", "src");
    await w.edit("src/x.txt", "changed\n");
    w.write("src/deep/new.txt", "my new file\n");
    for (const includeUnscoped of [false, true]) {
      const result = await w.rewind({ includeUnscoped });
      expect(moved(result)).toEqual(["lib/ -> src/"]);
      expect(result.diff?.keptAtMovedPaths).toEqual(["src/deep/new.txt", "src/x.txt"]);
      expect(result.diff?.deleted).toEqual([]);
    }
  });

  it("does not name a refused move, a file that is back as it was, or a move of an earlier turn", async () => {
    const w = setUp(kind);
    await w.turn();
    await w.move("mine.txt", "moved.txt");
    await w.turn();
    await w.refusedMove("a.txt", "b.txt");
    await w.move("a.txt", "c.txt");
    await w.move("c.txt", "a.txt");
    const result = await w.rewind();
    expect(result.diff?.movesNotUndone).toBeUndefined();
    expect(result.diff?.overwrittenByMoves).toBeUndefined();
    expect(result.diff?.keptAtMovedPaths).toBeUndefined();
    expect([w.read("a.txt"), w.read("b.txt"), w.read("moved.txt")]).toEqual([
      "one\n",
      "two\n",
      "mine\n",
    ]);
  });

  it("keeps a file whose name changed only in letter case, on a disk that ignores case", async () => {
    const w = setUp(kind);
    if (!existsSync(w.at("A.TXT"))) return;
    await w.turn();
    await w.edit("a.txt", "one, longer\n");
    await w.move("a.txt", "t1");
    await w.move("t1", "A.txt");
    await w.edit("A.txt", "one, much longer\n");
    const result = await w.rewind({ includeUnscoped: true });
    expect(moved(result)).toEqual(["a.txt -> A.txt"]);
    expect(readdirSync(w.dir)).toContain("A.txt");
    expect(w.read("A.txt")).toBe("one, much longer\n");
  });

  it.each(["person", "script", "json"])("says it to a %s, before and after", async (reader) => {
    const w = setUp(kind);
    await w.turn();
    await w.edit("mine.txt", "changed\n");
    await w.move("a.txt", "b.txt");
    const lines = [
      "Not undone (1; Omega moved or copied these, and /rewind leaves them at the new path, also with --include-unscoped): a.txt -> b.txt",
      "Was overwritten, not brought back (1; a move or copy took its place): b.txt",
    ];
    const redo = "/redo puts back the files this /rewind modified or removed.";
    const [out, err, asked]: [string[], string[], string[]] = [[], [], []];
    const command = createRewindSlashCommand<void>({
      io: {
        stdout: { write: (text: string) => out.push(text) > 0 },
        stderr: { write: (text: string) => err.push(text) > 0 },
        personTyped: reader === "person",
        confirm: async (request: ChatConfirmRequest) => asked.push(request.detail ?? "") > 0,
      },
      json: reader === "json",
      workspaceRoot: w.dir,
      checkpointStore: w.store,
      getHistory: () => [{ role: "user", content: "move it" }],
      afterRewind: async () => undefined,
    });
    await command.run("/rewind 1 --both --dry-run", undefined as never);
    await command.run("/rewind 1 --both", undefined as never);
    expect(out).toHaveLength(2);
    expect(asked.join("\n")).not.toContain(redo);
    for (const line of lines) expect(asked.join("\n")).toContain(line);
    expect(err).toEqual(
      reader === "script" ? [...lines, ...lines, redo].map((line) => `${line}\n`) : [],
    );
    out.forEach((text, index) => {
      // --include-unscoped does not take a moved file back, so a person does not read it here. A script reads what it did before.
      if (reader !== "json")
        expect(text).toMatch(
          reader === "script"
            ? /by default \(2;.*reverts them too\): a\.txt, b\.txt\n/
            : index === 0
              ? /reverts them too\): a\.txt\n/
              : /Not restored \(1; these may be your own edits\): a\.txt\n/,
        );
      for (const line of lines) expect(text.includes(line)).toBe(reader === "person");
      expect(text.includes(redo)).toBe(reader === "person" && index === 1);
      if (reader !== "json") return;
      expect(JSON.parse(text).rewind.diff).toMatchObject({
        movesNotUndone: [{ from: "a.txt", to: "b.txt", copy: false }],
        overwrittenByMoves: ["b.txt"],
      });
    });
    expect((await w.store.redoLastRestore?.())?.applied).toBe(true);
    expect([w.read("a.txt"), w.read("b.txt"), w.read("mine.txt")]).toEqual([
      undefined,
      "one\n",
      "changed\n",
    ]);
  });
});
