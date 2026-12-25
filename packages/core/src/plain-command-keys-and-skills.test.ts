/**
 * What a person does every day with a protected folder in the home directory: signing in with a key, and reading and starting a
 * skill. A program started without a shell and a shell line are answered alike, but for the key.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { keyFiles, startedFile } from "./shell-line-mentions.js";

let above: string;
let home: string;
let root: string;
let sandbox: LocalSandbox;
const fill = (word: string): string => word.replaceAll("{H}", home).replaceAll("{R}", root);
const direct = async (...words: readonly string[]) => {
  const [command = "", ...args] = words.map(fill);
  return await sandbox.inspectCommand({ command, args });
};
const line = async (text: string) =>
  await sandbox.inspectCommand({ command: "bash", args: ["-lc", fill(text)] });
const NOTHING = { unresolved: [] };

beforeAll(async () => {
  above = await realpath(await mkdtemp(path.join(tmpdir(), "omega-keys-skills-")));
  [home, root] = [path.join(above, "home"), path.join(above, "work")];
  const files = [
    "home/.ssh/id",
    "home/.tool/skills/s1/SKILL.md",
    "home/.tool/skills/s1/run.py",
    "home/.tool/skills/s1/run.sh",
    "home/.shared/s2/SKILL.md",
    "work/a.txt",
  ];
  for (const file of files) {
    await mkdir(path.dirname(path.join(above, file)), { recursive: true });
    await writeFile(path.join(above, file), "text\n");
  }
  await symlink(
    path.join(home, ".shared/s2"),
    path.join(home, ".tool/skills/s2"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const antiLeak = {
    forbiddenPaths: [".env", path.join(home, ".ssh"), path.join(home, ".tool")],
    readOnlyNames: [".git"],
  };
  sandbox = new LocalSandbox({
    root,
    env: { HOME: home },
    antiLeak: {
      ...antiLeak,
      ...Object.fromEntries([
        [
          Symbol.for("omega.sandbox.readable-folders") as unknown as string,
          [path.join(home, ".tool/skills")],
        ],
      ]),
    },
  });
});
afterAll(async () => {
  await sandbox.dispose();
  await rm(above, { recursive: true, force: true });
});

describe("a key a command signs in with", () => {
  it.each(
    [
      ["ssh", "-i", "{H}/.ssh/id", "host"],
      ["ssh", "-i{H}/.ssh/id", "host", "ls -la"],
      [
        "ssh",
        "-p",
        "2222",
        "-i",
        "{H}/.ssh/id",
        "-o",
        "StrictHostKeyChecking=no",
        "me@host",
        "uptime",
      ],
      ["ssh", "me@host", "-i", "{H}/.ssh/id"],
      ["ssh", "-o", "IdentityFile={H}/.ssh/id", "host"],
      ["scp", "-i", "{H}/.ssh/id", "{R}/a.txt", "host:/srv/"],
      ["sftp", "-i", "{H}/.ssh/id", "host"],
      ["ssh-add", "{H}/.ssh/id"],
      ["ssh-add", "-t", "3600", "{H}/.ssh/id"],
      ["timeout", "20", "ssh", "-i", "{H}/.ssh/id", "host"],
      ["rsync", "-av", "-e", "ssh -i {H}/.ssh/id", "{R}/a.txt", "host:/srv/"],
      ["rsync", "-av", "-e", "ssh -p 22 -i '{H}/.ssh/id'", "{R}/a.txt", "host:/srv/"],
      ["rsync", "--rsh=ssh -i '{H}/.ssh/id'", "-av", "{R}/a.txt", "host:/srv/"],
    ].map((words) => [words.join(" "), words] as const),
  )("is used, not read: %s", async (_text, words) => {
    expect(await direct(...words)).toEqual(NOTHING);
  });

  it("is only the word of that option", () => {
    const places = (...words: string[]) => [...keyFiles(words)];
    expect(places("ssh", "-vi", "K", "host", "cat", "-i", "K")).toEqual([2]);
    expect(places("ssh", "-F", "K", "-i", "K", "host")).toEqual([4]);
    expect(places("scp", "-i", "K", "a", "-i", "K")).toEqual([2]);
    expect(places("ssh-add", "-T", "K")).toEqual([]);
    expect(places("./ssh", "-i", "K")).toEqual([]);
    expect(places("cat", "-i", "K")).toEqual([]);
    expect(places("/usr/bin/ssh", "-i", "K")).toEqual(process.platform === "win32" ? [] : [2]);
    const onWindows = process.platform === "win32" ? [2] : [];
    for (const folder of ["", "C:\\Windows\\System32\\OpenSSH\\", "C:/Program Files/Git/usr/bin/"])
      expect(places(`${folder}ssh.exe`, "-i", "K"), folder).toEqual(onWindows);
    for (const folder of [".\\", "C:\\w\\", "C:\\Windows\\System32\\OpenSSH\\..\\"])
      expect(places(`${folder}ssh.exe`, "-i", "K"), folder).toEqual([]);
  });
});

describe("a folder of skills inside a protected folder", () => {
  const commands: readonly string[][] = [
    ["cat", "{H}/.tool/skills/s1/SKILL.md"],
    ["head", "-n", "5", "{H}/.tool/skills/s1/SKILL.md"],
    ["ls", "-la", "{H}/.tool/skills"],
    ["grep", "-rn", "x", "{H}/.tool/skills/s1"],
    ["python3", "{H}/.tool/skills/s1/run.py"],
    ["python3", "-u", "{H}/.tool/skills/s1/run.py", "--in", "{R}/a.txt"],
    ["{H}/.tool/skills/s1/run.sh", "x"],
    ["cat", "{H}/.tool/skills/s2/SKILL.md"],
  ];
  it.each(commands.map((words) => [words.join(" "), words] as const))(
    "may be read and started from: %s",
    async (text, words) => {
      expect(await direct(...words)).toEqual(NOTHING);
      expect((await line(text)).refusal).toBeUndefined();
      expect(
        (await line(text)).unresolved.filter(({ factor }) => factor === "unresolvable_path_shape"),
      ).toEqual([]);
    },
  );

  it("knows the file a command starts", () => {
    expect(startedFile(["python3", "-u", "a.py", "b"])).toBe(2);
    expect(startedFile(["env", "A=1", "node", "a.mjs"])).toBe(3);
    expect(startedFile(["uv", "run", "/x/a.py"])).toBe(2);
    expect(startedFile(["/x/run.sh"])).toBe(0);
    for (const words of [
      ["python3", "-c", "a"],
      ["node", "-e", "a"],
      ["cat", "a"],
      ["python3", "-m", "pytest", "a"],
    ])
      expect(startedFile(words), words.join(" ")).toBeUndefined();
  });
});
