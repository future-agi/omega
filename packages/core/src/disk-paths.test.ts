/** A path on another computer is judged from its text. A Windows disk, on every system. */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asked, drive, harddisk, volume } from "./windows-disk.test-helper.js";

const host = vi.hoisted(() => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  return { platform };
});
vi.mock("node:path", async (original) => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:fs", async (original) => {
  const { onWindowsDisk } = await import("./windows-disk.test-helper.js");
  return onWindowsDisk(await original<object>());
});
vi.mock("node:fs/promises", async (original) => {
  const { onWindowsDisk } = await import("./windows-disk.test-helper.js");
  return onWindowsDisk(await original<object>());
});

import { lookupSpelling, namesShare, openedSpelling, openWorkspaceAt } from "./disk-paths.js";
import { isPathInsideRoot } from "./path-containment.js";
import { PathReads } from "./path-lookups.js";
import { LocalSandbox } from "./sandbox.js";
import { withoutWebAddresses } from "./shell-line-paths.js";

const root = "C:\\project";
mkdirSync(root);
mkdirSync(`${root}\\src`);
mkdirSync(`${root}\\.omega`);
for (const file of ["a.txt", ".env", "src\\b.txt", ".omega\\state.json"]) {
  writeFileSync(`${root}\\${file}`, "text\n");
}

const sandbox = (at = root): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root: at,
    commandDenylist: ["shutdown"],
    antiLeak: { forbiddenPaths: [".git"], forbiddenNames: [".env"], readOnlyNames: [".omega"] },
  });
const inspect = (line: string, cwd?: string) =>
  sandbox().inspectCommand({
    command: "bash",
    args: ["-c", line],
    ...(cwd === undefined ? {} : { cwd }),
  });

beforeEach(() => {
  asked.length = 0;
  vi.spyOn(process, "cwd").mockReturnValue(root); // `/a` is on the drive of the working directory
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  Object.defineProperty(process, "platform", { value: host.platform });
  rmSync(drive, { recursive: true, force: true });
});

describe("web addresses", () => {
  it.each([
    "git clone https://192.0.2.1/x.git",
    "git fetch https://192.0.2.1/x.git main",
    "curl -o out.txt https://192.0.2.1/x",
    "npm view x --registry https://192.0.2.1/",
    "gh pr view https://192.0.2.1/a/b/pull/1",
    "git log --grep=https://192.0.2.1/x",
    "git grep https://192.0.2.1/x",
    "git diff https://192.0.2.1/x",
    'git commit -m "see https://192.0.2.1/x"',
    "python3 -c \"get('https://192.0.2.1/x')\"",
    "URL=https://192.0.2.1/x; curl $URL",
    "git clone git@192.0.2.1:a/b.git",
  ])("%s", async (line) => {
    expect((await inspect(line)).refusal).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("leaves the rest of the word, a file: address and a drive", () => {
    expect(withoutWebAddresses("https://host/x?file=/project/.env").trim()).toBe(
      "?file=/project/.env",
    );
    for (const text of ["file:///project/.env", "C://project/.env", "sqlite:///project/.env"]) {
      expect(withoutWebAddresses(text)).toBe(text);
    }
  });
});

describe("a path on another computer", () => {
  it.each([
    "cat //192.0.2.1/share/x",
    "cat '\\\\192.0.2.1\\share\\x'",
    "cat '\\\\?\\UNC\\192.0.2.1\\share\\x'",
    "cat '\\\\.\\UNC\\192.0.2.1\\share\\x'",
    "cat '\\\\192.0.2.1@SSL\\share\\x'",
    "cat file:////192.0.2.1/share/x",
    "ls //192.0.2.1/share/*",
    "ls '//192.0.2.1/share/'*",
    "ls //192.0.2.1/share/../other",
    "find . -name '//192.0.2.1/share/.env*'",
    "grep -r x //192.0.2.1/share",
    "echo x > //192.0.2.1/share/x",
    "cat < //192.0.2.1/share/x",
    "cd //192.0.2.1/share && cat x",
    "cd //192.0.2.1/share && git commit -m x",
    "git -C //192.0.2.1/share status",
    "git --git-dir=//192.0.2.1/share/.git commit -m x",
    "tar -C //192.0.2.1/share -xf a.tar",
    "//192.0.2.1/share/tool.exe",
    "PATH=//192.0.2.1/share git status",
    "for x in //192.0.2.1/share/*; do cat $x; done",
    "python3 -c \"open('//192.0.2.1/share/x')\"",
  ])("%s", async (line) => {
    await inspect(line);
    expect(asked).toEqual([]);
  });

  it("is not looked up as a working directory or by a file tool", async () => {
    const share = "\\\\192.0.2.1\\share";
    expect((await inspect("ls", share)).refusal).toContain("escapes root");
    await expect(sandbox().readFile(`${share}\\x`)).rejects.toThrow("escapes root");
    await expect(sandbox().writeFile("//192.0.2.1/share/x", "x")).rejects.toThrow("escapes root");
    await expect(sandbox().listFiles(share)).rejects.toThrow("escapes root");
    expect(isPathInsideRoot(root, share)).toBe(false);
    const byDevice = "\\\\?\\GLOBALROOT\\Device\\Mup\\192.0.2.1\\share\\x";
    expect(isPathInsideRoot(root, byDevice)).toBe(false);
    await expect(sandbox().readFile(byDevice)).rejects.toThrow("escapes root");
    expect(asked).toEqual([]);
  });

  it("gives no answer, also when every question reads the disk", async () => {
    for (const remember of [true, false]) {
      const reads = new PathReads(remember);
      expect(await reads.realPath("\\\\192.0.2.1\\share\\x")).toBeUndefined();
      expect(await reads.realPath(`${root}\\a.txt`)).toBe(`${root}\\a.txt`);
      expect(await reads.changed()).toBe(false);
    }
    expect(asked).toEqual([]);
  });

  it("is looked up on the share a workspace was opened on", () => {
    expect(lookupSpelling("\\\\Server\\Work\\a")).toBeUndefined();
    openWorkspaceAt("\\\\server\\work\\project");
    expect(lookupSpelling("\\\\Server\\Work\\a")).toBe("\\\\Server\\Work\\a");
    expect(lookupSpelling("//server/work/a")).toBe("//server/work/a");
    expect(lookupSpelling("\\\\server\\other\\a")).toBeUndefined();
    expect(lookupSpelling("\\\\server2\\work\\a")).toBeUndefined();
  });
});

describe("a path on this computer", () => {
  it("is judged the same in every spelling", async () => {
    for (const file of [
      ".env",
      "C:/project/.env",
      "/project/.env",
      "'//?/C:/project/.env'",
      "'\\\\?\\C:\\project\\.env'",
      "'\\\\.\\C:\\project\\.env'",
      "'\\\\.\\Global\\C:\\project\\.env'",
      "'\\\\?\\GLOBALROOT\\GLOBAL??\\C:\\project\\.env'",
      `'${volume}project\\.env'`,
      `"${volume.replaceAll("\\", "\\\\")}project\\\\.env"`,
      `'${harddisk}project\\.env'`,
      `'${harddisk.replaceAll("\\", "/")}project/.env'`,
      "file:///project/.env",
    ]) {
      expect((await inspect(`cat ${file}`)).refusal, file).toContain(".env");
    }
    expect(asked).toEqual([]);
  });

  it("is told apart by its text", () => {
    expect(lookupSpelling("C:\\a")).toBe("C:\\a");
    expect(lookupSpelling("\\\\?\\C:\\a")).toBe("C:\\a");
    expect(lookupSpelling("///a/b")).toBe("///a/b");
    expect(lookupSpelling("\\\\.\\pipe\\a")).toBeUndefined();
    const disk = "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\a";
    for (const local of [disk, `${volume}a`, "\\\\.\\HarddiskVolume3\\a"]) {
      expect(lookupSpelling(local), local).toBe(local);
    }
    for (const other of [
      "\\\\?\\GLOBALROOT\\Device\\Mup\\a\\b",
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\..\\Mup\\a\\b",
      "\\\\?\\GLOBALROOT\\GLOBAL??\\UNC\\a\\b",
      "\\\\.\\Global\\UNC\\a\\b",
    ]) {
      expect(lookupSpelling(other), other).toBeUndefined();
    }
    for (const word of [
      "//host/share",
      "//host/share/a b",
      "\\\\my-host_1.example\\a share\\x",
      "//192.0.2.1@SSL@8443/share/x",
      "//?/UNC/host/share",
      "//?/C:/a",
      "//./C:/a b(1)",
    ]) {
      expect(namesShare(word), word).toBe(true);
    }
    for (const word of [
      "//s/a*/b/p",
      "//{print}",
      "//,/x/p",
      "// a/b",
      "//host",
      "///a/b",
      "/a/b",
    ]) {
      expect(namesShare(word), word).toBe(false);
    }
  });

  it("is always looked up on macOS and Linux", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      expect(lookupSpelling("//project/.env")).toBe("//project/.env");
      expect(namesShare("//project/.env")).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", { value: "win32" });
    }
  });
});

describe("a name as Windows programs open it", () => {
  it("has no dots and spaces at its end, unless it is nothing else", () => {
    for (const [spelled, opened] of [
      ["C:\\project\\a.txt", "C:\\project\\a.txt"],
      ["C:\\project\\a.txt.", "C:\\project\\a.txt"],
      ["C:\\project.\\src.. \\a. .", "C:\\project\\src\\a"],
      ["C:\\project\\...", "C:\\project\\..."],
      ["C:\\project\\.env", "C:\\project\\.env"],
      ["C:\\", "C:\\"],
      ["\\\\?\\C:\\project\\a.", "C:\\project\\a"],
      ["C:/project/src::$INDEX_ALLOCATION/a.txt::$DATA", "C:\\project\\src\\a.txt"],
      ["C:\\project\\a.txt:12", "C:\\project\\a.txt:12"],
      ["C:src::$INDEX_ALLOCATION\\a.", "C:src\\a"],
      ["C:\\project\\k::$INDEX_ALLOCATION\\a.txt", "C:\\project\\k\\a.txt"],
      [".\\k::$DATA", ".\\k"],
      ["C:.", "C:."],
      ["::$DATA", "::$DATA"],
      [`C:\\${".".repeat(200_000)}a`, `C:\\${".".repeat(200_000)}a`],
    ] as const)
      expect(openedSpelling(spelled)).toBe(opened);
  });

  it.each([
    "cat .env.",
    "findstr x .env..",
    "cat '.env. .'",
    "cat src/../.env.",
    "cat ./.env.",
    "cat C:/project/.env.",
    "cat C:/project./.env",
    "cat //./C:/project/.env.",
    "cat .git./config",
    "echo x > .git./new",
  ])("is compared under that name too: %s", async (line) => {
    expect((await inspect(line)).refusal).toContain("anti-leak");
  });

  it.each([
    ".env.",
    "C:\\project\\.env. .",
    "\\\\?\\C:\\project\\.env",
    "\\\\.\\C:\\project\\.env.",
    ".git::$INDEX_ALLOCATION\\config",
    ".env::$DATA",
    "C:.git::$INDEX_ALLOCATION\\config",
  ])("counts for a command without a shell: %s", async (name) => {
    const command = { command: "findstr", args: ["x", name] };
    expect((await sandbox().inspectCommand(command)).refusal).toContain("anti-leak");
  });

  it("is compared as written as well: a link whose own name ends in a dot", async () => {
    symlinkSync(`${drive}/project/.env`, `${drive}/project/link.`);
    for (const args of [["--in=link."], ["link."]])
      expect((await sandbox().inspectCommand({ command: "node", args })).refusal).toContain(".env");
  });

  it("counts for the file tools", async () => {
    for (const name of [".env.", ".env ", ".git.\\config"])
      await expect(sandbox().readFile(name)).rejects.toThrow("anti-leak");
    await expect(sandbox().writeFile(".omega.\\state.json", "x")).rejects.toThrow("anti-leak");
  });

  it.each([
    "go test ./...",
    "cat a.txt.",
    "cat .env.example.",
    "cat .gitignore.",
    "ls src.",
    "echo done.",
  ])("changes nothing else: %s", async (line) => {
    expect((await inspect(line)).refusal).toBeUndefined();
  });
});
