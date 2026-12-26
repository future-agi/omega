/**
 * Before a person has said yes, nothing in a chat looks at another computer: Windows signs in there with the person's name as soon
 * as somebody asks about a path on it. Every look of the process is counted here, on a real Windows computer, for each tool, for
 * commands and for /undo. The other computer has a name that no computer can have, and a look at it is answered with "not there",
 * so none leaves this one.
 */
import { spawnSync } from "node:child_process";
import childProcess from "node:child_process";
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createBaselineBashTools, createCorePersonalTools, type ToolDefinition } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import {
  askTrustOfFolder,
  execFile,
  personsPath,
  programFile,
  spawnForModel,
  spawnSync as startSync,
} from "../own-programs.js";
import { stepEditHistory } from "./edit-history-step.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { holdPlaces, ruleOver } from "./rule-places.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

const SHARE = "\\\\srv.invalid\\share";
/** Links in the project that lead there: a folder, a file, one below a folder, one behind another link, a protected name. */
const LINKS: readonly (readonly [name: string, target: string, kind: "dir" | "file"])[] = [
  ["far", SHARE, "dir"],
  ["far.txt", `${SHARE}\\x.txt`, "file"],
  ["src/far", `${SHARE}\\src`, "dir"],
  ["chain", "far", "dir"],
  [".env", `${SHARE}\\env`, "file"],
  ["docs/.git", `${SHARE}\\git`, "dir"],
];
const NAMES = [
  `${SHARE}\\x.txt`,
  "//srv.invalid/share/x.txt",
  "\\\\?\\UNC\\srv.invalid\\share\\x.txt",
  "\\\\?\\GLOBALROOT\\Device\\Mup\\srv.invalid\\share\\x.txt",
];
const PLACES = [...NAMES, "far/x.txt", "far.txt", "src/far/x.ts", "chain/x.txt"];

const looks: string[] = [];
let root = "";
let undoPatches = (): void => {};

/** Whether asking `name` about `place` asks the other computer; what stands in a link itself is on this one. */
function isThere(place: unknown, name: string): boolean {
  if (typeof place !== "string") return false;
  if (/^[\\/]{2}(?![?.][\\/])|^\\\\[?.]\\(?:GLOBALROOT\\Device\\Mup|UNC)\\/iu.test(place))
    return !/^[\\/]{2}localhost/iu.test(place);
  const full = path.resolve(place).toLowerCase();
  return LINKS.some(([link]) => {
    const own = path.join(root, link).toLowerCase();
    return full.startsWith(`${own}\\`) || (full === own && !/^(?:lstat|readlink)/u.test(name));
  });
}

type Fn = (...args: unknown[]) => unknown;
function countLooks(): () => void {
  const undo: (() => void)[] = [];
  const patch = (owner: object, name: string, shown = name): void => {
    const from = owner as Record<string, Fn>;
    const was = from[name]!;
    const counted: Fn = function (this: unknown, ...args) {
      if (!isThere(args[0], shown)) return was.apply(this, args);
      looks.push(`${shown} ${String(args[0])}`);
      const gone = Object.assign(new Error(`ENOENT: ${String(args[0])}`), { code: "ENOENT" });
      if (owner === promises) return Promise.reject(gone);
      const done = args.at(-1);
      if (typeof done === "function") return void process.nextTick(done as Fn, gone);
      if (name === "existsSync") return false;
      if ((args[1] as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false)
        return undefined;
      throw gone;
    };
    from[name] = Object.assign(counted, was);
    undo.push(() => void (from[name] = was));
  };
  const asks = ["stat", "lstat", "readlink", "realpath", "open", "readFile", "readdir", "access"];
  for (const name of asks) {
    patch(promises, name);
    patch(fs, name);
    patch(fs, `${name}Sync`);
  }
  patch(fs, "existsSync");
  patch(fs.realpathSync, "native", "realpathSync.native");
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
    const from = childProcess as unknown as Record<string, Fn>;
    const was = from[name]!;
    from[name] = (...args) => {
      const words = `${String(args[0])} ${Array.isArray(args[1]) ? args[1].join(" ") : ""}`;
      if (words.includes("srv.invalid")) looks.push(`${name} ${words}`);
      return was(...args);
    };
    undo.push(() => void (from[name] = was));
  }
  syncBuiltinESMExports();
  return () => {
    for (const each of undo) each();
    syncBuiltinESMExports();
  };
}

const sandboxOf = (): ReadRootSandbox =>
  new ReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });

/** What the chat does with a call until the person has answered; the person says no. Whether the call runs. */
async function ask(toolName: string, args: object, mode = "default"): Promise<boolean> {
  const sandbox = sandboxOf();
  let atTheCard: number | undefined;
  const confirm = async (): Promise<boolean> => {
    atTheCard ??= looks.length;
    return false;
  };
  const approve = makeChatApproveTool(
    {
      env: {},
      stdout: { write: () => true },
      sessionToolApprovals: new SessionToolApprovals(),
      confirm,
    } as never,
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => mode as never,
    () => [],
    () => true,
  );
  const { approved } = await approve(
    asBuiltInCall({ id: "a", callId: "c", reason: "test", toolName, arguments: args } as never),
  );
  await sandbox.dispose();
  if (atTheCard !== undefined) looks.length = atTheCard;
  return approved;
}

const git = (...args: string[]): void => {
  const done = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (done.status !== 0) throw new Error(done.stderr);
};

const onWindows = describe.runIf(process.platform === "win32");
onWindows("a computer that nobody has said yes to", { timeout: 60_000 }, () => {
  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "omega-looks-")));
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "docs"));
    for (const file of ["a.js", "src/b.ts", "docs/n.md"])
      fs.writeFileSync(path.join(root, file), "x\n");
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { far: `node ${NAMES[1]}`, link: "node far/x.js" } }),
    );
    fs.writeFileSync(path.join(root, "run.sh"), "far/x.cmd now\n");
    git("init", "-q");
    git("add", "a.js");
    for (const [name, target, kind] of LINKS) fs.symlinkSync(target, path.join(root, name), kind);
    undoPatches = countLooks();
  });
  afterAll(() => {
    undoPatches();
    for (const [name] of LINKS) fs.rmSync(path.join(root, name), { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => void (looks.length = 0));

  it("is counted when somebody looks at it, by its name and through a link", () => {
    expect(fs.existsSync(NAMES[0]!)).toBe(false);
    expect(fs.existsSync(path.join(root, "far", "x.txt"))).toBe(false);
    fs.lstatSync(path.join(root, "far"));
    expect(looks).toHaveLength(2);
  });

  it.each(PLACES)("gets no look from the file tools for %s", async (place) => {
    for (const mode of ["default", "full-access"]) {
      await ask("file_write", { path: place, content: "x" }, mode);
      await ask("edit_file", { path: place, oldString: "a", newString: "b" }, mode);
      await ask("file_delete", { path: place }, mode);
      await ask("file_move", { from: "a.js", to: place }, mode);
      await ask("file_move", { from: place, to: "b.js" }, mode);
      for (const tool of ["file_read", "file_list", "grep", "view_image"])
        await ask(tool, { path: place, pattern: "x" }, mode);
    }
    expect(looks).toEqual([]);
  });

  it("gets no look from a tool that runs without a question", async () => {
    const tools = new Map<string, ToolDefinition>(
      [...createCorePersonalTools(), ...createBaselineBashTools()].map((tool) => [tool.name, tool]),
    );
    const sandbox = sandboxOf();
    const context = { sandbox, workspaceRoot: root } as never;
    const run = async (name: string, args: object): Promise<unknown> => {
      try {
        return await tools.get(name)!.execute(args as never, context);
      } catch (error) {
        return (error as Error).message;
      }
    };
    for (const place of ["far", ...PLACES.slice(NAMES.length), ".env"])
      for (const tool of ["file_read", "file_list", "grep"])
        expect(await run(tool, { path: place, pattern: "x" })).toEqual(expect.any(String));
    // What lies beside such a link is read as ever.
    expect(JSON.stringify(await run("file_read", { path: "docs/n.md" }))).toContain("x\\n");
    await run("file_list", { path: "." });
    await run("grep", { path: ".", pattern: "x" });
    await sandbox.dispose();
    expect(looks).toEqual([]);
  });

  it.each([
    "cat @",
    "ls -la @",
    "cp @ b.txt",
    "rm -rf @",
    "echo x > @",
    "cat @ > ../b.txt",
    "cp @ ../b.txt",
    "cp b.txt @ && echo x > ../b.txt",
    "echo x > ../b.txt || echo y > @",
    "cat < @",
    "cd @ && ls",
    "node @",
    "npm --prefix @ test",
    "make -C @",
    "tar -czf a.tgz @",
    "for f in @/*; do cat $f; done",
    "git -C @ status",
    "git add @",
    "git commit -F @",
  ])("gets no look from the command %s", async (line) => {
    for (const place of ["//srv.invalid/share/x", "far/x", "far", "far.txt", "chain/x"])
      for (const tool of ["shell", "terminal_exec"])
        await ask(tool, { command: line.replaceAll("@", place) });
    expect(looks).toEqual([]);
  });

  describe("in a project that has no such link", () => {
    let before = "";
    beforeAll(() => {
      before = root;
      root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "omega-looks-git-")));
      fs.writeFileSync(path.join(root, "a.js"), "x\n");
      git("init", "-q");
      git("add", "a.js");
    });
    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
      root = before;
    });

    // Omega asks git of its own about such a line, before the card, and git looks at each place that it is given.
    it.each([
      'git add "@"',
      "git add '@'",
      "git add -f '@'",
      "git restore -m '@'",
      "git commit -m one -- '@'",
      "git stash push -- '@'",
      "git rm -f '@'",
    ])("does not hand it to a git of its own: %s", async (line) => {
      for (const place of [
        "\\\\srv.invalid\\share/x",
        "\\\\srv.invalid\\share\\x",
        "//srv.invalid/share/x",
      ])
        for (const tool of ["shell", "terminal_exec"])
          await ask(tool, { command: line.replaceAll("@", place) });
      // With one stroke in front, as a shell reads it between double quotes, it is a folder of this drive.
      expect(looks.filter((look) => /[\\/]{2}srv\.invalid/.test(look))).toEqual([]);
    });
  });

  it("gets no look from a script of the project that names it, or from a folder to work in", async () => {
    for (const command of ["npm run far", "npm run link", "npm test", "ls -R", "cat .env"])
      await ask("shell", { command });
    for (const cwd of [SHARE, "far", "chain"])
      await ask("terminal_exec", { command: "node", args: ["a.js"], cwd });
    expect(looks).toEqual([]);
  });

  it.each([
    "far/x.cmd a",
    "./far/x a",
    '"far/x.exe" a',
    "true && far/x a",
    "chain/x a",
    "npm run link",
    "npm run far",
    "bash run.sh",
    "grep -Rn x .",
  ])("starts and reads nothing there before a yes: %s", async (command) => {
    expect(await ask("shell", { command })).toBe(false);
    expect(await ask("terminal_exec", { command })).toBe(false);
    expect(await ask("terminal_exec", { command: "bash", args: ["-lc", command] })).toBe(false);
    expect(looks).toEqual([]);
  });

  it("still runs what lies beside such a link", async () => {
    for (const command of ["node a.js", "cd src && cat b.ts", "cat docs/n.md", "grep -rn x ."])
      expect(await ask("shell", { command }), command).toBe(true);
    expect(looks).toEqual([]);
  });

  it("gets no look when Omega looks for a program from a folder whose `.git` leads there", () => {
    const before = process.cwd();
    process.chdir(path.join(root, "docs"));
    try {
      expect(personsPath()).not.toBe("");
      expect(programFile("git")).toMatch(/git\.exe$/i);
      expect(looks).toEqual([]);
    } finally {
      process.chdir(before);
    }
  });

  it("leaves git alone in such a folder until the person trusts it, and runs the git of the model", async () => {
    const inHere = ["rev-parse", "--is-inside-work-tree"];
    const lists = ["status", "--short"];
    const codeOf = (child: ReturnType<typeof spawnForModel>): Promise<unknown> =>
      new Promise((resolve) => child.once("error", resolve).once("close", resolve));
    let isTrusted = false;
    askTrustOfFolder(() => isTrusted, true);
    try {
      const why = /git was not started: this folder is not trusted/;
      expect(startSync("git", lists, { cwd: root }).error?.message).toMatch(why);
      expect(startSync("git", ["-c", "a.b=c", "-C", root, ...lists]).error?.message).toMatch(why);
      await expect(promisify(execFile)("git", lists, { cwd: root })).rejects.toThrow(why);
      expect(await codeOf(spawnForModel("git", inHere, { cwd: root }))).toBe(0);
      // Not from the folder that the tests run in: a look through a large one takes a moment.
      const init = startSync("git", ["init", "--quiet", path.join(root, "own")], { cwd: tmpdir() });
      expect(init.status).toBe(0);
      expect(startSync("git", lists, { cwd: path.join(root, "own") }).status).toBe(0);
      // Also one that reads the repository only, once the look has ended.
      expect(startSync("git", inHere, { cwd: root }).error?.message).toMatch(why);
      isTrusted = true;
      expect(startSync("git", inHere, { cwd: root }).status).toBe(0);
    } finally {
      askTrustOfFolder(() => false);
    }
    expect(looks).toEqual([]);
  });

  describe("with a rule of the person that names a folder", () => {
    const over = (toolName: string, args: object, places: readonly string[]): boolean => {
      holdPlaces([{ words: "never change it", places }], root);
      const request = { callId: "1", reason: "", toolName, arguments: args };
      return ruleOver(request as never, root) !== undefined;
    };
    afterEach(() => holdPlaces([], root));
    const WAYS = [...NAMES.map((name) => path.dirname(name)), "far", "chain"];

    it.each([
      "echo x > @/prod/a.txt",
      "rm -rf @/prod",
      "sed -i s/a/b/ @/prod/a.txt",
      "cp a.js @/prod/b.js",
      "mv a.js @/prod/",
      "node fix.js @/prod/a.txt",
      "mkdir -p @/prod/new",
      "cd @/prod && npm install",
      "cd @ && rm -rf prod",
      "git -C @/prod reset --hard",
      "find @/prod -name a.txt -delete",
      "for f in @/prod/*; do rm $f; done",
    ])("judges %s by its words, and nobody asks for the place", (line) => {
      for (const way of WAYS)
        for (const command of [line, line.replace("prod", "dev")]) {
          const isOver = over("shell", { command: command.replaceAll("@", way) }, ["prod"]);
          expect([way, command, isOver]).toEqual([way, command, command === line]);
        }
      expect(looks).toEqual([]);
    });

    it("does the same for a file tool, a folder to work in and a pattern", () => {
      for (const way of WAYS) {
        const file = `${way}/prod/a.txt`;
        expect(over("file_write", { path: file, content: "x" }, ["prod"]), way).toBe(true);
        expect(over("file_move", { from: "a.js", to: file }, ["prod"]), way).toBe(true);
        expect(over("shell", { command: "make", cwd: `${way}/prod` }, ["prod"]), way).toBe(true);
        expect(over("file_write", { path: `${way}/a.txt`, content: "x" }, ["prod"])).toBe(false);
      }
      for (const command of ["rm */x.txt", "rm -rf */*", "sed -i s/a/b/ **/*.txt", "git stash"])
        over("shell", { command }, ["prod"]);
      expect(looks).toEqual([]);
    });

    it("knows a place there by the words of a link and by its own name", () => {
      const inside = "far/shop/a.txt";
      for (const place of [`${SHARE}\\shop`, "//srv.invalid/share/shop", "far/shop"])
        expect(over("file_write", { path: inside, content: "x" }, [place]), place).toBe(true);
      const whole = { command: "rm -rf //srv.invalid/share/shop" };
      expect(over("shell", whole, [`${SHARE}\\shop\\prod`])).toBe(true);
      expect(over("shell", { command: "rm -rf ." }, ["far/shop"])).toBe(true);
      expect(looks).toEqual([]);
    });
  });

  it("gets no look from /undo and /redo of a chat that names it", () => {
    for (const place of PLACES)
      for (const command of ["undo", "redo"] as const) {
        const edit = { path: place, before: "a\n", after: "b\n" };
        stepEditHistory(
          command,
          { undoStack: [edit], redoStack: [edit] } as never,
          { workspaceRoot: root, force: true } as never,
        );
      }
    expect(looks).toEqual([]);
  });
});
