import { mkdtemp, readFile, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand } from "./init-command.js";
import {
  initChangeDirectory,
  initPathWord,
  initRerunArgs,
  initSmallerDirWord,
} from "./init-wording.js";

describe("the commands omega init prints on Windows are read by cmd.exe, PowerShell and Git Bash", () => {
  it("quotes a path with double quotes, and ends a drive root in a dot", () => {
    expect(initPathWord("C:\\work\\Ada L\\my-agent", "win32")).toBe('"C:\\work\\Ada L\\my-agent"');
    expect(initPathWord("C:\\work\\it's\\demo", "win32")).toBe('"C:\\work\\it\'s\\demo"');
    expect(initPathWord("D:\\", "win32")).toBe('"D:\\."');
  });

  it("keeps single quotes where a shell reads the character inside double quotes, and on every other platform", () => {
    expect(initPathWord("C:\\a$b", "win32")).toBe("'C:\\a$b'");
    expect(initPathWord("C:\\%TEMP%", "win32")).toBe("'C:\\%TEMP%'");
    expect(initPathWord("/w/it's", "linux")).toBe("'/w/it'\\''s'");
    expect(initPathWord("/w/demo", "darwin")).toBe("'/w/demo'");
  });

  it("changes to a folder on another drive with pushd, which cmd.exe and PowerShell both have", () => {
    expect(initChangeDirectory("C:\\work\\demo", "win32", "C:\\work")).toEqual([
      'cd "C:\\work\\demo"',
    ]);
    expect(initChangeDirectory("D:\\demo", "win32", "C:\\work")).toEqual(['pushd "D:\\demo"']);
    expect(initChangeDirectory("c:\\demo", "win32", "C:\\work")).toEqual(['cd "c:\\demo"']);
    expect(initChangeDirectory("C:\\work", "win32", "C:\\work")).toEqual([]);
    expect(initChangeDirectory("/tmp/demo", "linux", "/tmp")).toEqual(["cd '/tmp/demo'"]);
  });

  it("quotes the smaller starter's folder and the re-run's values the same way", () => {
    expect(initSmallerDirWord("..\\demo-py", "win32")).toBe('"..\\demo-py"');
    expect(initSmallerDirWord("demo-py", "win32")).toBe("demo-py");
    expect(initRerunArgs(["demo", "--brief", "answers billing questions"], "win32")).toBe(
      ' --brief "answers billing questions"',
    );
  });

  describe("omega init", () => {
    let root: string;
    beforeEach(async () => {
      root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-win-")));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    async function init(args: readonly string[]): Promise<string> {
      let out = "";
      await initCommand(args, {
        platform: "win32",
        sandboxNetworkHost: {
          platform: "win32",
          probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" }),
        },
        stdout: {
          write: (chunk) => {
            out += chunk;
          },
        },
        stderr: { write: () => undefined },
      });
      return out;
    }

    it("prints cd, the sandbox re-run and the starter's cd in double quotes", async () => {
      const target = path.join(root, "my agent");
      const out = await init([target, "--brief", "answers questions"]);
      expect(out).toContain(`"${target}"`);
      expect(out).not.toContain(`'${target}'`);
      expect(out).toContain(
        `omega init "${target}" --brief "answers questions" --sandbox none --force`,
      );
      expect(await readFile(path.join(target, "README.md"), "utf8")).toContain(
        'omega init --brief "answers questions" --sandbox none --force',
      );
      const starter = path.join(root, "py agent");
      expect(await init([starter, "--template", "langgraph-python"])).toContain(` "${starter}"\n`);
    });

    it("leaves the --json commands as they were", async () => {
      const target = path.join(root, "demo");
      expect(
        (JSON.parse(await init([target, "--json"])) as { commands: string[] }).commands[0],
      ).toBe(`cd '${target}'`);
    });
  });
});
