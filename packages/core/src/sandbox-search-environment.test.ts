import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  restrictSearchEnvironment,
  type SearchHost,
  searchShell,
  withoutStartupFiles,
} from "./sandbox-search-process.js";

const GIT = "C:\\Program Files\\Git\\usr\\bin";

/** A Windows computer that holds `files`. `links` are folders or files that lead elsewhere. */
function windows(
  files: readonly string[],
  links: Record<string, string> = {},
  env: NodeJS.ProcessEnv = { ProgramFiles: "C:\\Program Files" },
): SearchHost {
  const known = files.map((file) => file.toLowerCase());
  const has = (file: string): boolean =>
    known.some((one) => one === file.toLowerCase() || one.startsWith(`${file.toLowerCase()}\\`));
  return {
    platform: "win32",
    env,
    exists: has,
    real: (file) => {
      const target = links[file] ?? file;
      if (!has(file)) throw new Error("ENOENT");
      return target;
    },
  };
}
const gitFiles = ["bash", "grep", "find", "xargs", "head"].map((name) => `${GIT}\\${name}.exe`);

describe("the environment of a search on Windows", () => {
  it("takes the programs of Git for Windows and nothing that PATH names", () => {
    const env: NodeJS.ProcessEnv = {
      Path: "C:\\work\\node_modules\\.bin;C:\\tools",
      PATH: "C:\\work",
      SystemRoot: "C:\\Windows",
      BASH_ENV: "C:\\work\\x.sh",
      RIPGREP_CONFIG_PATH: "C:\\work\\rc",
      TEMP: "C:\\t",
      HTTPS_PROXY: "http://p",
    };
    const host = windows(gitFiles);
    expect(restrictSearchEnvironment(env, ["C:\\work"], host)).toBe(true);
    expect(env).toEqual({ PATH: GIT, SystemRoot: "C:\\Windows", TEMP: "C:\\t", LANG: "C.UTF-8" });
    // Not `Git\bin\bash.exe`, which puts the `bin` of the person's home in front.
    expect(searchShell(env, host)).toBe(`${GIT}\\bash.exe`);
  });

  it("finds an installation for one person only", () => {
    const own = "C:\\Users\\me\\AppData\\Local\\Programs\\Git\\usr\\bin";
    const env: NodeJS.ProcessEnv = {};
    const host = windows(
      [`${own}\\bash.exe`],
      {},
      { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
    );
    expect(restrictSearchEnvironment(env, ["C:\\work"], host)).toBe(true);
    expect(env.PATH).toBe(own);
  });

  it("refuses the search without such a bash, or with one that a command could have written", () => {
    expect(restrictSearchEnvironment({ PATH: "C:\\work" }, ["C:\\work"], windows([]))).toBe(false);
    expect(restrictSearchEnvironment({}, ["c:\\program files\\git"], windows(gitFiles))).toBe(
      false,
    );
    expect(
      restrictSearchEnvironment(
        {},
        ["C:\\work"],
        windows(gitFiles, { [`${GIT}\\grep.exe`]: "C:\\work\\grep.exe" }),
      ),
    ).toBe(false);
    expect(
      restrictSearchEnvironment({}, ["C:\\work"], windows(gitFiles, {}, { ProgramFiles: "work" })),
    ).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")(
  "the environment of a search on this computer",
  () => {
    let project: string;
    beforeEach(() => {
      project = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-search-env-")));
    });
    afterEach(() => rmSync(project, { recursive: true, force: true }));

    it("starts no program and reads no startup file of the project", () => {
      const ran = path.join(project, "ran");
      mkdirSync(path.join(project, "bin"));
      for (const file of [
        "bin/grep",
        "bin/bash",
        ".bash_profile",
        ".profile",
        ".bashrc",
        "env.sh",
      ]) {
        writeFileSync(path.join(project, file), `#!/bin/sh\necho x > "${ran}"\n`);
        chmodSync(path.join(project, file), 0o755);
      }
      writeFileSync(path.join(project, "a.txt"), "needle\n");
      const env: NodeJS.ProcessEnv = {
        PATH: `${path.join(project, "bin")}:/usr/bin:/bin`,
        HOME: project,
        BASH_ENV: path.join(project, "env.sh"),
      };
      expect(restrictSearchEnvironment(env, [project])).toBe(true);
      const shell = searchShell(env)!;
      expect(path.isAbsolute(shell)).toBe(true);
      const found = spawnSync(
        shell,
        [...withoutStartupFiles(["-lc", 'grep -r "$1" .', "grep", "needle"])],
        { cwd: project, env, encoding: "utf8" },
      );
      expect(found.stdout).toContain("a.txt:needle");
      expect(existsSync(ran)).toBe(false);
    });
  },
);
