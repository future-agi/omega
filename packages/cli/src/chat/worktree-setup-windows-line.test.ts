/** The set-up of a new worktree that is written as one line, on Windows: cmd gets it as it stands in the file. */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupCreatedWorktree } from "./worktree-setup.js";

/** What the set-up was started with. Null: it really starts. */
const starts = vi.hoisted(() => ({ seen: null as unknown[][] | null }));
vi.mock("../own-programs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../own-programs.js")>();
  const spawnForProject = (...given: unknown[]): unknown => {
    if (starts.seen === null)
      return (actual.spawnForProject as (...all: unknown[]) => unknown)(...given);
    starts.seen.push(given);
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      kill: () => true,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    setImmediate(() => child.emit("close", 0));
    return child;
  };
  return { ...actual, spawnForProject };
});

let base: string;
let worktree: string;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "omega set-up "));
  worktree = path.join(base, "the worktree");
  mkdirSync(path.join(base, "shop", ".omega"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", path.join(base, "shop"), ...args], { stdio: "ignore" });
  git("init", "-q");
  writeFileSync(path.join(base, "shop", "a.js"), "");
  git("add", ".");
  git("-c", "user.name=a", "-c", "user.email=a@example.invalid", "commit", "-qm", "a");
  git("worktree", "add", "-q", "-b", "w", worktree);
});
afterEach(() => {
  starts.seen = null;
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

function setUp(
  setup: string | readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  worktreeRoot = worktree,
) {
  const sourceRoot = path.join(base, "shop");
  writeFileSync(path.join(sourceRoot, ".omega", "worktree.json"), JSON.stringify({ setup }));
  return setupCreatedWorktree({
    sourceRoot,
    worktreeRoot,
    branch: "w",
    created: true,
    trusted: true,
    env,
  });
}

describe("what the set-up is started with", () => {
  beforeEach(() => void (starts.seen = []));

  it("on Windows a line goes to cmd as it is written, a list as before", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const env = { ComSpec: "C:\\Windows\\system32\\cmd.exe" };
    expect((await setUp('npm ci && node "my tools\\x.js"', env)).setupRan).toBe(true);
    await setUp(["node", 'say "x"'], env);
    const [line, list] = starts.seen!;
    expect(line!.slice(0, 2)).toEqual([
      env.ComSpec,
      ["/d", "/s", "/c", '"npm ci && node "my tools\\x.js""'],
    ]);
    expect(line![2]).toMatchObject({ windowsVerbatimArguments: true, cwd: worktree });
    expect(list!.slice(0, 2)).toEqual(["node", ['say "x"']]);
    expect(list![2]).not.toHaveProperty("windowsVerbatimArguments");
  });

  it.each([
    ["\\\\server.example\\share\\w", "network path"],
    ["\\\\wsl$\\Ubuntu\\w", "network path"],
    ["\\\\?\\UNC\\server.example\\share\\w", "network path"],
    ["//server.example/share/w", "network path"],
  ])("on Windows a line does not run in %s, where cmd cannot stand", async (folder, said) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const { errors, setupRan } = await setUp("npm ci", process.env, folder);
    expect(errors.join(" ")).toContain(said);
    expect(setupRan).toBe(false);
    expect(starts.seen).toEqual([]);
  });

  it("on Windows two lines do not run, a line end behind the one line is none", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    for (const two of ["npm ci\nnpm test", "npm ci\r\nnpm test"])
      expect((await setUp(two)).errors.join(" ")).toContain("Windows takes one line");
    expect(starts.seen).toEqual([]);
    expect((await setUp("npm ci\n")).setupRan).toBe(true);
  });

  it("elsewhere a line goes to the shell", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    await setUp("npm ci");
    expect(starts.seen![0]!.slice(0, 2)).toEqual(["/bin/sh", ["-c", "npm ci"]]);
  });
});

describe.runIf(process.platform === "win32")("on Windows", () => {
  const node = `"${process.execPath}"`;
  it.each([
    `${node} -e "require('fs').writeFileSync('made here.txt', 'x')"`,
    `echo x> "made here.txt" && ${node} "a.js"`,
    'npm --version && echo x> "made here.txt"',
  ])("the line runs in the worktree: %s", async (line) => {
    expect(await setUp(line)).toMatchObject({ ok: true, setupRan: true, errors: [] });
    expect(readFileSync(path.join(worktree, "made here.txt"), "utf8").trim()).toBe("x");
    expect(existsSync(path.join(base, "shop", "made here.txt"))).toBe(false);
  });

  it("the line gets neither Omega's own tokens nor other variables of the computer", async () => {
    const line =
      "echo %OMEGA_MODEL_API_KEY%_%OMEGA_ACCOUNT_TOKEN%_%UNLISTED_HOST_VALUE%_%npm_config_registry%> seen.txt";
    await setUp(line, {
      ...process.env,
      OMEGA_MODEL_API_KEY: "one",
      OMEGA_ACCOUNT_TOKEN: "two",
      UNLISTED_HOST_VALUE: "three",
      npm_config_registry: "https://registry.example.invalid/",
    });
    // cmd leaves the name of a variable that it does not have.
    expect(readFileSync(path.join(worktree, "seen.txt"), "utf8").trim()).toBe(
      "%OMEGA_MODEL_API_KEY%_%OMEGA_ACCOUNT_TOKEN%_%UNLISTED_HOST_VALUE%_https://registry.example.invalid/",
    );
  });

  it("the line runs in a worktree whose path has the long form", async () => {
    const long = `\\\\?\\${worktree}`;
    expect(await setUp("echo x> long.txt", process.env, long)).toMatchObject({ ok: true });
    expect(existsSync(path.join(worktree, "long.txt"))).toBe(true);
  });

  it("a line that fails says so, and a list says how to write npm", async () => {
    const failed = await setUp(`echo no good& ${node} -e "process.exit(3)"`);
    expect(failed.errors.join(" ")).toContain("setup command exited 3: no good");
    expect((await setUp(["npm", "ci"])).errors.join(" ")).toContain(
      'write "setup" as one line: "npm ci"',
    );
  });
});
