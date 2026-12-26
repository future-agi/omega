import { spawnSync as nodeSpawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { resolveGitRoot } from "./chat/directory-trust.js";
import {
  askTrustOfFolder,
  execFileSync,
  findProgram,
  looksOnPathOnly,
  pathFolders,
  personsEnvironment,
  personsPath,
  spawn,
  spawnForModel,
  spawnForProject,
  spawnSync,
  spawnSyncForPerson,
  type ProgramHost,
} from "./own-programs.js";

const packages = path.resolve(import.meta.dirname, "../..");
const sources = ["cli/src", "core/src"].flatMap((folder) =>
  readdirSync(path.join(packages, folder), { recursive: true, encoding: "utf8" })
    .map((name) => `${folder}/${name.replaceAll("\\", "/")}`)
    .filter(
      (name) =>
        /\.tsx?$/u.test(name) &&
        !/\.test\.tsx?$|\.test-helper\.ts$|\.child\.ts$|fixture|\/testing\/|pollution-red/u.test(
          name,
        ),
    ),
);
const read = (name: string): string => readFileSync(path.join(packages, name), "utf8");

describe("how Omega starts programs", () => {
  test("cli and core hold the same rule", () => {
    expect(read("cli/src/own-programs.ts")).toBe(read("core/src/own-programs.ts"));
  });

  test("every module takes its start of a program from own-programs.ts, not from Node", () => {
    expect(sources.length).toBeGreaterThan(1000);
    const past = sources.filter(
      (name) =>
        !name.endsWith("/own-programs.ts") &&
        read(name)
          .split("\n")
          .some(
            (line) =>
              /["'](?:node:)?child_process["']/u.test(line) &&
              !/^\s*(?:\*|\/\/)|^import type |typeof import\(/u.test(line),
          ),
    );
    expect(past).toEqual([
      "cli/src/compile-cache-folder.ts", // listens to the starts, starts none
      "cli/src/chat/orchestration-script-launcher-docker.ts", // the text of a check that runs in a container
      "core/src/sandbox-network-confinement.ts", // the text of a program that runs inside the sandbox of Linux
      "core/src/harness-os/model-planner/risk.ts", // a list of words
    ]);
  });

  test("the few that start a command of the project, the model or the person are these", () => {
    const using = (word: RegExp) =>
      sources.filter((name) => !name.endsWith("/own-programs.ts") && word.test(read(name))).sort();
    expect(using(/\bspawnForProject\b/u)).toEqual([
      "cli/src/chat/lifecycle-hooks.ts",
      "cli/src/chat/verify-tree.ts",
      "cli/src/chat/worktree-setup.ts",
      "cli/src/masked-child-output.ts",
      "core/src/harness-os/machine/command-driver.ts",
      "core/src/harness-os/reality/command-oracle.ts",
      "core/src/harness-os/sandbox/exec.ts",
      "core/src/harness-os/sandbox/service.ts",
      "core/src/mcp.ts",
    ]);
    expect(using(/\bspawnForModel\b/u)).toEqual(["core/src/sandbox.ts"]);
    expect(using(/\bspawn(?:Sync)?ForPerson\b/u)).toEqual([
      "cli/src/chat/background-worktree-actions.ts",
      "cli/src/chat/claude-code-backend.ts",
      "cli/src/chat/input-source.ts",
      "cli/src/chat/notify-sinks.ts",
      "cli/src/chat/plan-file.ts",
      "cli/src/chat/tui/answer-links.ts",
      "cli/src/deploy-local-open.ts",
      "cli/src/deploy-open.ts",
      "cli/src/dev/dev-open.ts",
      "cli/src/hub/hub-runner.ts",
      "cli/src/open-browser.ts",
      "core/src/mcp.ts",
    ]);
  });

  test("the search tools still ask for their program the way the sandbox knows them by", () => {
    const asks = " >/dev/null 2>&1 || exit 127";
    expect(
      read("core/src/baseline-bash-tools.ts").split(`command -v \${binary}${asks}`),
    ).toHaveLength(2); // one line, shared by grep and find_files
    expect(read("core/src/protected-search.ts")).toContain(`command -v grep${asks}`);
    expect(read("core/src/windows-command-spawn.ts")).toContain(`command -v rg${asks}`);
  });

  test("the bin says so before it loads anything else", () => {
    expect(read("cli/src/index.ts").match(/^import .*$/mu)![0]).toMatch(
      /^import "\.\/programs-from-path\.js";/u,
    );
  });
});

describe("where a program is looked for", () => {
  const files = new Set<string>();
  const host = (over: Partial<ProgramHost> = {}): ProgramHost => ({
    path: "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd",
    folders: ["C:\\work\\project\\src"],
    home: "C:\\Users\\me",
    isProgram: (file) => files.has(file.toLowerCase()),
    exists: (file) => files.has(file.toLowerCase()),
    real: (folder) => folder,
    ...over,
  });
  const have = (...names: string[]) => {
    files.clear();
    for (const name of names) files.add(name.toLowerCase());
  };

  test("in the folders of PATH, never in the project", () => {
    have(
      "C:\\work\\project\\src\\git.exe",
      "C:\\work\\project\\git.exe",
      "C:\\work\\project\\.git",
      "C:\\Program Files\\Git\\cmd\\git.exe",
    );
    expect(findProgram("git", host())).toEqual({ file: "C:\\Program Files\\Git\\cmd\\git.exe" });
    expect(findProgram("git", host({ path: "" }))).toEqual({
      inProject: "C:\\work\\project\\src\\git.exe",
    });
  });

  test("a PATH entry that is relative, empty or inside the project does not count", () => {
    have("C:\\work\\project\\.git", "C:\\work\\project\\tools\\git.exe", ".\\git.exe", "git.exe");
    expect(
      findProgram(
        "git",
        host({ path: ".;;tools;\\tools;C:tools;%TOOLS%;C:\\WORK\\Project\\tools" }),
      ),
    ).toEqual({ inProject: "C:\\WORK\\Project\\tools\\git.exe", onPath: true });
    expect(findProgram("git", host({ path: ".;;tools" }))).toEqual({});
  });

  test("a link into the project is the project", () => {
    have("C:\\work\\project\\.git", "D:\\link\\git.exe");
    expect(
      findProgram(
        "git",
        host({
          path: "D:\\link",
          real: (folder) => (folder === "D:\\link" ? "C:\\work\\project\\tools" : folder),
        }),
      ),
    ).toEqual({ inProject: "D:\\link\\git.exe", onPath: true });
  });

  test("quotes, spaces, umlauts and network folders in PATH", () => {
    expect(
      pathFolders(
        '"C:\\Program Files\\Git\\cmd";D:\\Jörg Müller\\bin;"D:\\a;b";\\\\server\\tools;D:/x',
      ),
    ).toEqual([
      "C:\\Program Files\\Git\\cmd",
      "D:\\Jörg Müller\\bin",
      "D:\\a;b",
      "\\\\server\\tools",
      "D:/x",
    ]);
    have("D:\\Jörg Müller\\bin\\rg.exe");
    expect(findProgram("rg", host({ path: "D:\\Jörg Müller\\bin" }))).toEqual({
      file: "D:\\Jörg Müller\\bin\\rg.exe",
    });
  });

  test("the first folder wins, and in it .com before .exe", () => {
    have("C:\\a\\x.exe", "C:\\b\\x.com", "C:\\b\\x.exe", "C:\\b\\y.tool");
    expect(findProgram("x", host({ path: "C:\\a;C:\\b" })).file).toBe("C:\\a\\x.exe");
    expect(findProgram("x", host({ path: "C:\\b;C:\\a" })).file).toBe("C:\\b\\x.com");
    expect(findProgram("y.tool", host({ path: "C:\\b" })).file).toBe("C:\\b\\y.tool");
  });

  test("a drive, or a folder around the person's home, is no project", () => {
    have("C:\\.git", "C:\\tools\\git.exe", "C:\\Users\\.git", "C:\\Users\\me\\bin\\git.exe");
    expect(findProgram("git", host({ path: "C:\\tools" })).file).toBe("C:\\tools\\git.exe");
    expect(
      findProgram("git", host({ path: "C:\\Users\\me\\bin", folders: ["C:\\Users\\me"] })).file,
    ).toBe("C:\\Users\\me\\bin\\git.exe");
  });

  test("the folders of Windows and of installed programs belong to no project", () => {
    have("C:\\Windows\\System32\\taskkill.exe", "C:\\Program Files\\Git\\cmd\\git.exe");
    const system = ["C:\\Windows", "C:\\Program Files"];
    for (const at of ["C:\\Windows", "C:\\Windows\\System32"])
      expect(findProgram("taskkill", host({ folders: [at], system })).file).toBe(
        "C:\\Windows\\System32\\taskkill.exe",
      );
    expect(findProgram("git", host({ folders: ["C:\\Program Files"], system })).file).toBe(
      "C:\\Program Files\\Git\\cmd\\git.exe",
    );
  });

  test("an environment inside the project counts only where it may", () => {
    have("C:\\work\\project\\.venv\\Scripts\\python.exe", "C:\\Python\\python.exe");
    const at = {
      path: "C:\\work\\project\\.venv\\Scripts;C:\\Python",
      folders: ["C:\\work\\project"],
    };
    expect(findProgram("python", host(at)).file).toBe("C:\\Python\\python.exe");
    expect(findProgram("python", host({ ...at, projectCounts: true })).file).toBe(
      "C:\\work\\project\\.venv\\Scripts\\python.exe",
    );
  });

  test("of two spellings of a variable the one that Node hands on counts", () => {
    expect(looksOnPathOnly({ nodefaultcurrentdirectoryinexepath: "1" })).toBe(true);
    expect(
      personsEnvironment({
        NODEFAULTCURRENTDIRECTORYINEXEPATH: "1",
        NoDefaultCurrentDirectoryInExePath: "omega",
      }),
    ).toEqual({
      NODEFAULTCURRENTDIRECTORYINEXEPATH: "1",
      NoDefaultCurrentDirectoryInExePath: "omega",
    });
  });

  test("the person's programs do not see what Omega set for itself, and keep what the person set", () => {
    expect(personsEnvironment({ A: "1", NoDefaultCurrentDirectoryInExePath: "omega" })).toEqual({
      A: "1",
    });
    expect(personsEnvironment({ A: "1", NODEFAULTCURRENTDIRECTORYINEXEPATH: "1" })).toEqual({
      A: "1",
      NODEFAULTCURRENTDIRECTORYINEXEPATH: "1",
    });
  });
});

describe.runIf(process.platform === "win32")("on Windows", () => {
  const made: string[] = [];
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const before = process.env.NoDefaultCurrentDirectoryInExePath;
  /** A folder with programs of its own. */
  const project = (): string => {
    const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega programs ")));
    made.push(folder);
    execFileSync("git", ["init", "-q", folder]);
    for (const name of ["git", "only-here"])
      copyFileSync(path.join(system, "whoami.exe"), path.join(folder, `${name}.exe`));
    return folder;
  };
  afterEach(() => {
    if (before === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
    else process.env.NoDefaultCurrentDirectoryInExePath = before;
    for (const folder of made.splice(0))
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("the git on PATH is started, and the trust question reads the right folder", () => {
    const cwd = project();
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    expect(spawnSync("git", ["--version"], { cwd, encoding: "utf8" }).stdout).toContain(
      "git version",
    );
    expect(spawnSyncForPerson("git", ["--version"], { cwd, encoding: "utf8" }).stdout).toContain(
      "git version",
    );
    expect(path.normalize(resolveGitRoot(cwd) ?? "")).toBe(cwd);
  });

  test("a program that is only in the project is not started, and one sentence says how to", async () => {
    const cwd = project();
    const says =
      /^only-here was found only inside this project .*Install only-here on this computer/u;
    expect(spawnSync("only-here", [], { cwd }).error?.message).toMatch(says);
    expect(() => execFileSync("only-here", [], { cwd, stdio: "ignore" })).toThrow(says);
    const error = await new Promise<Error>((resolve) =>
      spawn("only-here", [], { cwd, stdio: "ignore" }).once("error", resolve),
    );
    expect(error.message).toMatch(says);
    expect(spawnSync(path.join(cwd, "only-here.exe"), [], { cwd }).status).toBe(0);
  });

  test("an environment inside the project: for the person once it is trusted, for a command of the project, never for Omega itself", async () => {
    const cwd = project();
    const scripts = path.join(cwd, ".venv", "Scripts");
    mkdirSync(scripts, { recursive: true });
    for (const name of ["git", "own-python"])
      copyFileSync(path.join(system, "whoami.exe"), path.join(scripts, `${name}.exe`));
    const was = { folder: process.cwd(), path: process.env.PATH };
    try {
      process.chdir(cwd);
      process.env.PATH = `${scripts};${was.path}`;
      askTrustOfFolder(() => false);
      expect(spawnSyncForPerson("own-python", []).error?.message).toMatch(
        /^own-python was found only inside this project .*Write its full path to use it, or trust this folder\.$/u,
      );
      expect(personsPath()?.toLowerCase()).not.toContain(".venv");
      askTrustOfFolder((folder) => folder === process.cwd());
      expect(spawnSyncForPerson("own-python", []).status).toBe(0);
      expect((personsPath() ?? process.env.PATH).toLowerCase()).toContain(".venv");
      expect(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout).toContain("git version");
      expect(path.normalize(resolveGitRoot(cwd) ?? "")).toBe(cwd);
      expect(spawnSync("own-python", []).error?.message).toMatch(
        /^own-python was found only inside this project/u,
      );
      askTrustOfFolder(() => false);
      expect(
        await new Promise((resolve) =>
          spawnForProject("own-python", [], { stdio: "ignore" }).once("close", resolve),
        ),
      ).toBe(0);
    } finally {
      process.chdir(was.folder);
      process.env.PATH = was.path;
      askTrustOfFolder(() => false);
    }
  });

  test("started in a folder of Windows, its programs are found", () => {
    expect(spawnSync("taskkill", ["/?"], { cwd: system }).status).toBe(0);
    expect(spawnSync("whoami", [], { cwd: path.dirname(system) }).status).toBe(0);
  });

  test("Omega's shell and tools come from outside the project in the sandbox too", async () => {
    const cwd = project();
    const bin = path.join(cwd, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    for (const name of ["bash", "node"])
      copyFileSync(path.join(system, "whoami.exe"), path.join(bin, `${name}.exe`));
    const run = async (command: string, args: string[], PATH: string): Promise<string> => {
      const child = spawnForModel(command, args, {
        cwd,
        env: { SystemRoot: process.env.SystemRoot, PATH },
        stdio: ["ignore", "pipe", "ignore"],
      });
      let said = "";
      child.stdout!.on("data", (chunk) => {
        said += String(chunk);
      });
      await new Promise((resolve) => {
        child.once("error", (error) => {
          said += error.message;
          resolve(undefined);
        });
        child.once("close", resolve);
      });
      return said.trim();
    };
    expect(await run("node", ["-p", "40+2"], `${bin};${path.dirname(process.execPath)}`)).toBe(
      "42",
    );
    expect(await run("bash", ["-c", "echo x"], bin)).toMatch(
      /^bash was found only inside this project/u,
    );
    expect(await run("bash", ["-c", "echo x"], system)).not.toMatch(/\\/u);
  });

  test("a command in the sandbox: in a chat, one that is only in the project starts once the folder is trusted", async () => {
    const cwd = project();
    const sub = path.join(cwd, "sub");
    mkdirSync(sub);
    copyFileSync(path.join(system, "whoami.exe"), path.join(sub, "only-here.exe"));
    const run = async (start: typeof spawnForModel, at: string) =>
      await new Promise((resolve) => {
        const child = start("only-here", [], { cwd: at, stdio: "ignore" });
        child.once("error", (error) => resolve(error.message));
        child.once("close", resolve);
      });
    const no =
      /^only-here was found only inside this project .*Write its full path to use it, or trust this folder\.$/u;
    try {
      askTrustOfFolder(() => false, true);
      expect(await run(spawnForModel, cwd)).toMatch(no);
      expect(await run(spawnForProject, cwd)).toBe(0);
      askTrustOfFolder((folder) => folder === cwd, true);
      expect(await run(spawnForModel, cwd)).toBe(0);
      expect(await run(spawnForModel, sub)).toBe(0);
      askTrustOfFolder((folder) => folder === path.dirname(cwd), true);
      expect(await run(spawnForModel, sub)).toMatch(no);
      askTrustOfFolder(() => false);
      expect(await run(spawnForModel, cwd)).toBe(0);
    } finally {
      askTrustOfFolder(() => false);
    }
  });

  test("PATH in two spellings: the one the program sees is searched", () => {
    const cwd = project();
    const env = { Path: system, PATH: path.join(cwd, "tools"), SystemRoot: process.env.SystemRoot };
    mkdirSync(env.PATH);
    copyFileSync(path.join(system, "whoami.exe"), path.join(env.PATH, "other.exe"));
    const elsewhere = { cwd: system, env };
    expect(spawnSync("other", [], elsewhere).status).toBe(0);
    expect(spawnSync("whoami", [], elsewhere).error?.message).toContain("whoami");
  });

  test("a program that is missing is reported as before", () => {
    const cwd = project();
    const was = nodeSpawnSync("no-such-program-x", ["a"], { cwd }).error as NodeJS.ErrnoException;
    const is = spawnSync("no-such-program-x", ["a"], { cwd }).error as NodeJS.ErrnoException;
    expect({ ...is, message: is.message }).toEqual({ ...was, message: was.message });
  });

  test("a command of the project starts a program that is only there, with the environment it has without Omega", async () => {
    const cwd = project();
    process.env.NoDefaultCurrentDirectoryInExePath = "omega";
    const ran = async (command: string, args: string[]): Promise<string> => {
      const child = spawnForProject(command, args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
      let said = "";
      child.stdout!.on("data", (chunk) => {
        said += String(chunk);
      });
      const code = await new Promise((resolve) => {
        child.once("error", (error) => resolve(error.message));
        child.once("close", resolve);
      });
      return `${String(code)} ${said.trim()}`;
    };
    expect(await ran("only-here", [])).toMatch(/^0 \S/u);
    expect(await ran("cmd", ["/d", "/c", "only-here && set NoDefault"])).toMatch(/^1 \S+$/u);
    expect(await ran("git", ["--version"])).toContain("git version");
    expect(process.env.NoDefaultCurrentDirectoryInExePath).toBe("omega");
  });
});
