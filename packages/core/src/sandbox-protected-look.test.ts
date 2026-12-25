// The chat in a home folder: `~/.omega` and `~/.config/gcloud` are protected paths of the workspace and can hold a million files.
// A command does not wait until all of them are read, and a change of one is still found or refused.
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type LocalSandboxPolicy, type SandboxShellConfinement } from "./index.js";
import { EMPTY_SANDBOX_KERNEL_RULES } from "./sandbox-kernel-rules.js";

const disk = vi.hoisted(() => ({
  read: [] as string[],
  readTakesMs: 0,
  fileSystem: 0xef53,
  wholeSeconds: false,
  listed: [] as string[],
  hangs: "",
  waiting: [] as (() => void)[],
  ahead: "",
  find: "real" as "real" | "none" | "late" | "deep",
  levels: [] as number[],
  cores: 16,
}));
/** The disk that did not answer does now. */
const answers = async () => {
  disk.hangs = "";
  for (const answer of disk.waiting.splice(0)) answer();
  await new Promise((resolve) => setTimeout(resolve, 10));
};

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    statfs: async () => ({ type: disk.fileSystem }),
    readdir: async (...args: Parameters<typeof real.readdir>) => {
      disk.listed.push(String(args[0]));
      return disk.hangs !== "" && String(args[0]).includes(disk.hangs)
        ? new Promise<never>((_resolve, reject) => {
            disk.waiting.push(() => reject(new Error("no answer")));
          })
        : real.readdir(...args);
    },
    lstat: async (...args: Parameters<typeof real.lstat>) => {
      const info = await real.lstat(...args);
      if (disk.ahead !== "" && String(args[0]).endsWith(disk.ahead))
        return Object.assign(info, { ctimeMs: Number(info.ctimeMs) + 3_600_000 });
      return disk.wholeSeconds
        ? Object.assign(info, { ctimeMs: Math.floor(Number(info.ctimeMs) / 1_000) * 1_000 })
        : info;
    },
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      disk.read.push(String(args[0]));
      if (String(args[0]).includes("gcloud"))
        await new Promise((resolve) => setTimeout(resolve, disk.readTakesMs));
      return real.readFile(...args);
    },
  };
});
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => disk.cores,
}));
vi.mock("./changed-files.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./changed-files.js")>();
  return {
    findChangedIn: (...args: Parameters<typeof real.findChangedIn>) => {
      disk.levels.push(args[0].length);
      if (disk.find === "real" || (disk.find === "deep" && disk.levels.length < 3))
        return real.findChangedIn(...args);
      if (disk.find === "none") return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const late = { isChanged: false, links: [], folders: [], others: [], isComplete: false };
        args[3].addEventListener("abort", () => resolve(late), { once: true });
      });
    },
  };
});
// Stands for a Mac: the plan is a seatbelt plan, and the command starts without the driver, which is not there on another system.
vi.mock("./sandbox-shell-confinement.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sandbox-shell-confinement.js")>()),
  applySandboxShellConfinement: (_plan: unknown, command: string, args: readonly string[]) => ({
    command,
    args,
  }),
}));

const LOOK_MS = Symbol.for("omega.sandbox.protected-look-ms");
/** What refuses a chat's command when a path that no rule of the kernel holds changed while it ran: nobody knows by whom. */
const FOUND =
  "changed while the command ran, by the command or another program (the command ran and ";
const found = (matched: string) => `Sandbox anti-leak policy: ${matched} ${FOUND}`;
/** The same in every other sandbox: programs match these words. */
const DETECTED = "Sandbox anti-leak policy detected command mutation of protected path: ";
/** What a command says whose result stands, when a path that the kernel holds, or what it links to, changed meanwhile, or cannot be checked. */
const changedInside = (held: string) => `Omega: this command or another program changed ${held}.\n`;
const changedBehind = (folder: string) =>
  `Omega: this command or another program changed what ${folder} links to.\n`;
const CHANGED = changedBehind(".config/gcloud");
const NOT_ALL = "Omega may miss changes that commands make behind links in .config/gcloud.\n";
const says = (line: string) => ({
  exitCode: 0,
  stdout: "3\n",
  stderr: expect.stringContaining(line),
});

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-protected-look-")));
  await mkdir(path.join(root, ".config", "gcloud", "logs"), { recursive: true });
  await mkdir(path.join(root, ".omega", "chat-sessions.v2"), { recursive: true });
  for (const name of ["a", "b", "c"])
    await writeFile(path.join(root, ".config", "gcloud", "logs", name), "log\n");
  await writeFile(path.join(root, ".omega", "state.json"), "{}\n");
  await writeFile(path.join(root, "notes"), "mine\n");
  await symlink(path.join(root, "notes"), path.join(root, ".config", "gcloud", "notes"));
  await symlink(path.join(root, "notes"), path.join(root, ".omega", "notes"));
  await mkdir(path.join(root, "dot", "files"), { recursive: true });
  await writeFile(path.join(root, "dot", "files", "key"), "mine\n");
  await symlink(path.join("files", "key"), path.join(root, "dot", "way"));
  await symlink(path.join(root, "dot", "way"), path.join(root, ".config", "gcloud", "key"));
  // A second set of the same names, which a command can move into their places.
  for (const folder of ["gcloud", "omega/chat-sessions.v2", "dot/files"])
    await mkdir(path.join(root, "spare", folder), { recursive: true });
  await writeFile(path.join(root, "spare", "omega", "state.json"), "[]\n");
  await symlink(path.join(root, "notes"), path.join(root, "spare", "omega", "notes"));
  await writeFile(path.join(root, "spare", "dot", "files", "key"), "other\n");
  await symlink(path.join("files", "key"), path.join(root, "spare", "dot", "way"));
  // Every date is older than the command.
  await new Promise((resolve) => setTimeout(resolve, 60));
  Object.assign(disk, {
    read: [],
    readTakesMs: 0,
    fileSystem: 0xef53,
    wholeSeconds: false,
    listed: [],
    hangs: "",
    ahead: "",
    find: "real",
    levels: [],
    cores: 16,
  });
});
afterEach(async () => {
  await answers();
  await rm(root, { recursive: true, force: true });
});

/** Stands for a Mac whose kernel lets no command write below `held`. */
function macThatHolds(given: LocalSandboxPolicy, held: readonly string[]): LocalSandbox {
  class Mac extends LocalSandbox {
    protected override planShellConfinement(): SandboxShellConfinement {
      return {
        requested: "auto",
        mechanism: "macos-seatbelt",
        active: true,
        writableRoots: [root],
        readsConfined: false,
        profile: "",
        kernelRules: { ...EMPTY_SANDBOX_KERNEL_RULES, secretPaths: held },
      };
    }
  }
  return new Mac(given);
}

function policy(
  lookMs: number | undefined,
  forbiddenPaths = [".omega", path.join(root, ".config", "gcloud")],
): LocalSandboxPolicy {
  return {
    mode: "local",
    root,
    confineShell: "off",
    antiLeak: {
      forbiddenPaths,
      commandMutationMetadataOnlyPaths: [".omega"],
      commandMutationExemptPaths: [".omega/chat-sessions.v2", ".omega/chat-sessions.json"],
      ...(lookMs === undefined ? {} : { [LOOK_MS]: lookMs }),
    },
  };
}

/** A program with the paths put together at run time, so that only the look after the command can see them. */
const program = (body: string) => ({
  command: process.execPath,
  args: [
    "-e",
    `const fs = require("fs"), store = [".con", "fig/gcl", "oud"].join(""), own = [".om", "ega"].join(""); ${body}; console.log(3)`,
  ],
});
const readBelow = (folder: string): string[] => disk.read.filter((file) => file.includes(folder));

describe.skipIf(process.platform === "win32")(
  "a protected path with too many files to read before a command",
  () => {
    it("holds up no command, and is not read again before the next one", async () => {
      disk.readTakesMs = 1_000;
      const sandbox = new LocalSandbox(policy(200));
      await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stdout: "3\n" });
      // The look ends with the file it was at. Without the limit every file is read, before the command and after it.
      expect(readBelow("gcloud")).toHaveLength(1);
      await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stdout: "3\n" });
      expect(readBelow("gcloud")).toHaveLength(1);
    });

    it.each([
      ["a file is written", `fs.writeFileSync(store + "/logs/b", "changed")`, ".config/gcloud"],
      [
        "a file is written with the date set back",
        `const s = fs.statSync(store + "/logs/b"); fs.writeFileSync(store + "/logs/b", "gol\\n"); fs.utimesSync(store + "/logs/b", s.atime, s.mtime)`,
        ".config/gcloud",
      ],
      ["a file is made", `fs.writeFileSync(store + "/logs/new", "")`, ".config/gcloud"],
      ["a file is deleted", `fs.unlinkSync(store + "/logs/c")`, ".config/gcloud"],
      ["a file is made readable", `fs.chmodSync(store + "/logs/a", 0o666)`, ".config/gcloud"],
      ["the whole folder is gone", `fs.rmSync(store, { recursive: true })`, ".config/gcloud"],
      [
        "the folder is replaced",
        `fs.renameSync(store, "old"); fs.mkdirSync(store)`,
        ".config/gcloud",
      ],
      [
        "the target of a link in it is written",
        `fs.writeFileSync("notes", "changed")`,
        ".config/gcloud",
      ],
      ["the target of a link in it is deleted", `fs.unlinkSync("notes")`, ".config/gcloud"],
      ["Omega's own folder is written", `fs.writeFileSync(own + "/state.json", "[]")`, ".omega"],
      [
        "a file is deleted beside the chat's own files",
        `fs.unlinkSync(own + "/state.json")`,
        ".omega",
      ],
      // `spare` was made long before the command, and a rename dates only the folder that moves.
      [
        "an older folder takes the place of the one above it",
        `fs.renameSync(".config", "gone"); fs.renameSync("spare", ".config")`,
        ".config/gcloud",
      ],
      [
        "a link to an older folder takes the place of the one above it",
        `fs.renameSync(".config", "gone"); fs.symlinkSync("spare", ".config")`,
        ".config/gcloud",
      ],
      [
        "an older folder takes the place of Omega's own",
        `fs.renameSync(own, "gone"); fs.renameSync("spare/omega", own)`,
        ".omega",
      ],
      [
        "the folder above a link's target is deleted",
        `fs.rmSync("dot", { recursive: true })`,
        ".config/gcloud",
      ],
      [
        "an older folder takes the place of the one above a link's target",
        `fs.renameSync("dot", "gone"); fs.renameSync("spare/dot", "dot")`,
        ".config/gcloud",
      ],
      [
        "a link between a link and its target is set elsewhere",
        `fs.unlinkSync("dot/way"); fs.symlinkSync("../spare/dot/files/key", "dot/way")`,
        ".config/gcloud",
      ],
    ])(
      "is searched after the command where no kernel rule holds it: %s",
      async (_what, body, matched) => {
        const sandbox = new LocalSandbox(policy(0));
        await expect(sandbox.run(program(body))).rejects.toThrow(found(matched));
      },
    );

    it.each([
      ["can be entered and not listed", 0o311],
      ["can be listed and not entered", 0o644],
    ])(
      "stops no command where a folder in it %s, and says once that the look was not complete",
      async (_how, mode) => {
        if (process.getuid?.() === 0) return;
        const logs = path.join(root, ".config", "gcloud", "logs");
        await chmod(logs, mode);
        await new Promise((resolve) => setTimeout(resolve, 60));
        for (const lookMs of [0, 5_000]) {
          const sandbox = new LocalSandbox(policy(lookMs));
          await expect(sandbox.run(program(""))).resolves.toMatchObject({
            stdout: "3\n",
            stderr: expect.stringMatching(
              /^Omega may miss changes that commands make in \.config\/gcloud: not all of it was searched\.\n$/u,
            ),
          });
          await expect(sandbox.run(program(""))).resolves.toMatchObject({
            exitCode: 0,
            stderr: "",
          });
          await expect(
            sandbox.run(program(`fs.writeFileSync(store + "/new", "")`)),
          ).rejects.toThrow(found(".config/gcloud"));
          await rm(path.join(root, ".config", "gcloud", "new"));
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        await chmod(logs, 0o755);
      },
    );

    it.each([0, 5_000])(
      "with a link to the home folder in it stops no command, and says once that not all was searched (look of %d ms)",
      async (lookMs) => {
        const gcloud = path.join(root, ".config", "gcloud");
        await symlink(root, path.join(gcloud, "home"));
        await symlink("..", path.join(gcloud, "logs", "up"));
        await new Promise((resolve) => setTimeout(resolve, 60));
        const sandbox = new LocalSandbox(policy(lookMs, [gcloud]));
        await expect(
          sandbox.run(program(`fs.writeFileSync("other", ""); fs.mkdirSync("made")`)),
        ).resolves.toMatchObject({
          stdout: "3\n",
          stderr:
            "Omega may miss changes that commands make in .config/gcloud: not all of it was searched.\n",
        });
        await expect(
          sandbox.run(program(`fs.writeFileSync("made/other", "")`)),
        ).resolves.toMatchObject({ exitCode: 0, stderr: "" });
        await expect(
          sandbox.run(program(`fs.writeFileSync(store + "/logs/b", "changed")`)),
        ).rejects.toThrow(found(".config/gcloud"));
      },
    );

    it("is searched as well where the system has no `find` for it", async () => {
      disk.find = "none";
      const sandbox = new LocalSandbox(policy(0));
      await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stderr: "" });
      await expect(
        sandbox.run(program(`fs.writeFileSync(store + "/logs/b", "changed")`)),
      ).rejects.toThrow(found(".config/gcloud"));
    });

    // On a machine with two cores the time can end before the lowest folders of a very large one were looked at.
    it.runIf(process.platform === "linux")(
      "looks near the top first, and behind the links there, when the time does not last for all of it",
      {
        timeout: 40_000,
      },
      async () => {
        const gcloud = path.join(root, ".config", "gcloud");
        await mkdir(path.join(gcloud, "logs", "deep", "deeper"), { recursive: true });
        await symlink(path.join(root, "notes"), path.join(gcloud, "logs", "to-notes"));
        await new Promise((resolve) => setTimeout(resolve, 60));
        for (const body of [
          `fs.writeFileSync(store + "/logs/b", "changed")`,
          `fs.writeFileSync("dot/files/key", "changed")`,
          `fs.writeFileSync("notes", "changed")`,
        ]) {
          Object.assign(disk, { find: "deep", levels: [] });
          await expect(new LocalSandbox(policy(0, [gcloud])).run(program(body))).rejects.toThrow(
            found(".config/gcloud"),
          );
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        Object.assign(disk, { find: "deep", levels: [] });
        await expect(new LocalSandbox(policy(0, [gcloud])).run(program(""))).resolves.toMatchObject(
          {
            stderr: expect.stringContaining("not all of it was searched"),
          },
        );
      },
    );

    it("holds a result back no longer where a disk behind a link does not answer, and only once", {
      timeout: 20_000,
    }, async () => {
      const gcloud = path.join(root, ".config", "gcloud");
      await mkdir(path.join(root, "cloud-drive"));
      await symlink(path.join(root, "cloud-drive"), path.join(gcloud, "drive"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      Object.assign(disk, { find: "none", hangs: "cloud-drive" });
      const sandbox = new LocalSandbox(policy(0));
      const timed = async () => {
        const started = Date.now(),
          { stderr } = await sandbox.run(program(""));
        return { stderr, ms: Date.now() - started };
      };
      const first = await timed();
      expect(first.stderr).toContain(
        "Omega may miss changes that commands make in .config/gcloud:",
      );
      expect(first.ms).toBeLessThan(7_000);
      const second = await timed();
      expect(second.ms).toBeLessThan(3_000);
      // The rest of the folder is still searched.
      await expect(
        sandbox.run(program(`fs.writeFileSync(store + "/logs/b", "changed")`)),
      ).rejects.toThrow(found(".config/gcloud"));
    });

    it.each([
      [16, 5],
      [3, 10],
    ])(
      "with %d cores holds a result back for %d seconds at most, for all protected folders together",
      {
        timeout: 30_000,
      },
      async (cores, seconds) => {
        Object.assign(disk, { find: "late", cores });
        const folders = [".aws", ".kube", ".config/gcloud"].map((folder) =>
          path.join(root, folder),
        );
        for (const folder of folders.slice(0, 2))
          await mkdir(path.join(folder, "deep"), { recursive: true });
        await new Promise((resolve) => setTimeout(resolve, 60));
        const sandbox = new LocalSandbox(policy(0, folders)),
          started = Date.now();
        const { stderr } = await sandbox.run(program(""));
        expect(Date.now() - started).toBeGreaterThanOrEqual(seconds * 1_000);
        expect(Date.now() - started).toBeLessThan(seconds * 1_000 + 2_500);
        expect(stderr.match(/not all of it was searched/gu)).toHaveLength(3);
      },
    );

    // Linux alone takes any bytes as a name, as an old archive has them.
    it.runIf(process.platform === "linux").each([
      ["file", 0],
      ["folder", 0],
      ["file", 5_000],
      ["folder", 5_000],
    ])(
      "with a %s in it whose name is no UTF-8 stops no command, and a change is still found (look of %d ms)",
      async (kind, lookMs) => {
        const at = Buffer.concat([
          Buffer.from(path.join(root, ".config", "gcloud", "logs", "r")),
          Buffer.from([0xe9]),
        ]);
        const deep = Buffer.concat([at, Buffer.from("/deep")]);
        if (kind === "folder") await mkdir(deep, { recursive: true });
        await writeFile(kind === "file" ? at : Buffer.concat([deep, Buffer.from("/file")]), "one");
        await new Promise((resolve) => setTimeout(resolve, 60));
        const run = (body: string) => new LocalSandbox(policy(lookMs)).run(program(body));
        await expect(run("")).resolves.toMatchObject({ exitCode: 0, stdout: "3\n" });
        await expect(run(`fs.writeFileSync(store + "/logs/b", "two")`)).rejects.toThrow(
          found(".config/gcloud"),
        );
        if (lookMs > 0) return;
        const there = `Buffer.concat([Buffer.from(store + "/logs/r"), Buffer.from([0xe9]), Buffer.from("${kind === "file" ? "" : "/deep/file"}")])`;
        await expect(run(`fs.writeFileSync(${there}, "two")`)).rejects.toThrow(
          found(".config/gcloud"),
        );
      },
    );

    describe.runIf(process.platform === "linux")("with links to names that are no UTF-8", () => {
      const odd = (folder: string, last: number, rest = "") =>
        Buffer.concat([
          Buffer.from(path.join(folder, "r")),
          Buffer.from([last]),
          Buffer.from(rest),
        ]);
      beforeEach(async () => {
        const logs = path.join(root, ".config", "gcloud", "logs"),
          dot = path.join(root, "dot");
        for (const last of [0xe8, 0xe9]) await writeFile(odd(logs, last), "one");
        await writeFile(path.join(logs, "r\ufffd"), "one");
        for (const last of [0xe8, 0xe9]) {
          await mkdir(odd(dot, last));
          await writeFile(odd(dot, last, "/file"), "one");
        }
        await symlink(odd(dot, 0xe9), path.join(logs, "to-folder"));
        await symlink(odd(dot, 0xe9, "/file"), path.join(logs, "to-file"));
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      const run = (body: string) =>
        new LocalSandbox(policy(0)).run(
          program(
            `const odd = (folder, last, rest = "") => Buffer.concat([Buffer.from(folder + "/r"), Buffer.from([last]), Buffer.from(rest)]), logs = store + "/logs"; ${body}`,
          ),
        );

      it("blames no command that changed something beside them", async () => {
        for (const body of [
          "",
          `fs.writeFileSync("dot/beside", "")`,
          `fs.writeFileSync(odd("dot", 0xe8, "/file"), "two")`,
        ])
          await expect(run(body)).resolves.toMatchObject({ exitCode: 0, stdout: "3\n" });
      });

      it.each([
        ["the file is written", `fs.writeFileSync(odd("dot", 0xe9, "/file"), "two")`],
        ["the file goes away", `fs.unlinkSync(odd("dot", 0xe9, "/file"))`],
        [
          "an older folder takes the place",
          `fs.renameSync(odd("dot", 0xe9), "dot/gone"); fs.renameSync(odd("dot", 0xe8), odd("dot", 0xe9))`,
        ],
        [
          "one of two names that read the same is written",
          `fs.writeFileSync(odd(logs, 0xe8), "two")`,
        ],
      ])("finds that %s", async (_what, body) => {
        await expect(run(body)).rejects.toThrow(found(".config/gcloud"));
      });
    });

    it("goes by the dates where a small folder cannot be read to its end", async () => {
      const logs = path.join(root, ".config", "gcloud", "logs");
      await symlink("circle", path.join(logs, "circle"));
      await mkdir(path.join(logs, "closed"));
      await chmod(path.join(logs, "closed"), 0o000);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const run = (body: string) => new LocalSandbox(policy(5_000)).run(program(body));
      await expect(run("")).resolves.toMatchObject({ exitCode: 0, stdout: "3\n" });
      await expect(run(`fs.writeFileSync(store + "/logs/b", "changed")`)).rejects.toThrow(FOUND);
      await chmod(path.join(logs, "closed"), 0o755);
    });

    it("stops no command for a file from a time when the clock was ahead, a link that leads to itself or a closed folder", async () => {
      const logs = path.join(root, ".config", "gcloud", "logs");
      await symlink("circle", path.join(logs, "circle"));
      await writeFile(path.join(logs, "two\nlines"), "");
      await mkdir(path.join(logs, "closed"));
      await chmod(path.join(logs, "closed"), 0o000);
      await new Promise((resolve) => setTimeout(resolve, 60));
      disk.ahead = path.join("logs", "a");
      const sandbox = new LocalSandbox(policy(0));
      for (const _time of [1, 2])
        await expect(sandbox.run(program(""))).resolves.toMatchObject({
          exitCode: 0,
          stdout: "3\n",
        });
      await expect(
        sandbox.run(program(`fs.writeFileSync(store + "/logs/b", "changed")`)),
      ).rejects.toThrow(found(".config/gcloud"));
      await chmod(path.join(logs, "closed"), 0o755);
    });

    it("says nothing about a command that changed nothing, or only what the chat itself keeps there", async () => {
      const sandbox = new LocalSandbox(policy(0));
      await chmod(path.join(root, "notes"), 0o600);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await expect(
        sandbox.run(
          program(
            `fs.readFileSync(store + "/logs/a"); fs.writeFileSync(own + "/chat-sessions.v2/one", ""); fs.writeFileSync(own + "/chat-sessions.json", ""); fs.writeFileSync("other", ""); fs.writeFileSync("dot/other", "")`,
          ),
        ),
      ).resolves.toMatchObject({ exitCode: 0, stdout: "3\n" });
    });

    it("is read in full where the disk's dates cannot be trusted, and Git's folder always", async () => {
      disk.fileSystem = 0x6969; // NFS
      await new LocalSandbox(policy(0)).run(program(""));
      expect(readBelow("gcloud").length).toBeGreaterThanOrEqual(8);
      Object.assign(disk, { read: [], fileSystem: 0xef53, wholeSeconds: true }); // ext3
      await expect(
        new LocalSandbox(policy(0)).run(program(`fs.writeFileSync(store + "/logs/b", "changed")`)),
      ).rejects.toThrow(found(".config/gcloud"));
      disk.wholeSeconds = false;

      await mkdir(path.join(root, ".git"));
      await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
      disk.fileSystem = 0xef53;
      const sandbox = new LocalSandbox(policy(0, [".git"]));
      await expect(
        sandbox.run(
          program(
            `fs.writeFileSync(".g" + "it/index.lock", ""); fs.unlinkSync(".g" + "it/index.lock")`,
          ),
        ),
      ).resolves.toMatchObject({ exitCode: 0 });
      await expect(sandbox.run(program(`fs.writeFileSync(".g" + "it/HEAD", "x")`))).rejects.toThrow(
        found(".git"),
      );
    });

    it("is left to the kernel only where a rule of the command's own plan holds it", async () => {
      disk.readTakesMs = 100;
      const gcloud = path.join(root, ".config", "gcloud");
      // Here nothing refuses the write, as the kernel would. That nobody looks for it afterwards shows that its rule is relied on.
      const mac = macThatHolds(policy(60, [gcloud]), [path.join(root, ".config")]);
      await expect(
        mac.run(program(`fs.writeFileSync(store + "/logs/b", "1")`)),
      ).resolves.toMatchObject({ exitCode: 0, stderr: "" });
      expect(readBelow("gcloud")).toHaveLength(0);

      const other = macThatHolds(policy(0, [gcloud]), [path.join(root, ".config", "gc")]);
      await expect(other.run(program(`fs.writeFileSync(store + "/logs/b", "2")`))).rejects.toThrow(
        FOUND,
      );
    });

    it.each([
      ["is written", `fs.writeFileSync("dot/files/key", "changed")`],
      ["is deleted", `fs.unlinkSync("dot/files/key")`],
      ["is an older file now", `fs.renameSync("spare/dot/files/key", "dot/files/key")`],
      [
        "is in an older folder now",
        `fs.renameSync("dot", "gone"); fs.renameSync("spare/dot", "dot"); fs.writeFileSync("dot/beside", "")`,
      ],
      [
        "is another one, as a link on the way was set elsewhere",
        `fs.unlinkSync("dot/way"); fs.symlinkSync("../spare/dot/files/key", "dot/way")`,
      ],
      ["was not there before", `fs.writeFileSync("missing", "")`],
    ])(
      "tells that what a link in it leads to %s, also where the kernel holds the folder",
      async (_what, body) => {
        const gcloud = path.join(root, ".config", "gcloud");
        await symlink(path.join(root, "missing"), path.join(gcloud, "nowhere"));
        await expect(
          macThatHolds(policy(0, [gcloud]), [gcloud]).run(program(body)),
        ).resolves.toMatchObject(says(CHANGED));
        expect(readBelow("gcloud")).toHaveLength(0);
      },
    );

    it("lists the names in it once, and blames no command that changed nothing behind its links", async () => {
      const gcloud = path.join(root, ".config", "gcloud"),
        sandbox = macThatHolds(policy(0, [gcloud]), [gcloud]);
      const names = () => disk.listed.filter((folder) => folder.includes("gcloud")).length;
      for (const body of [
        `fs.readFileSync(store + "/key")`,
        `fs.writeFileSync("dot/files/beside", ""); fs.writeFileSync("other", "")`,
      ])
        await expect(sandbox.run(program(body))).resolves.toMatchObject({ exitCode: 0 });
      expect(names()).toBe(2);
      // A link that a person makes later is found, and only its folder is listed again.
      await symlink(
        path.join(root, "spare", "dot", "files", "key"),
        path.join(gcloud, "logs", "later"),
      );
      await expect(
        sandbox.run(program(`fs.writeFileSync("spare/dot/files/key", "changed")`)),
      ).resolves.toMatchObject(says(CHANGED));
      expect(names()).toBe(3);
    });

    it("holds up no command for long where not even the names come, and does not ask again", async () => {
      const gcloud = path.join(root, ".config", "gcloud"),
        sandbox = macThatHolds(policy(0, [gcloud]), [gcloud]);
      disk.hangs = "gcloud";
      await expect(sandbox.run(program(""))).resolves.toMatchObject({
        exitCode: 0,
        stderr: NOT_ALL,
      });
      const asked = disk.listed.length,
        started = Date.now();
      await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stderr: "" });
      expect(disk.listed).toHaveLength(asked);
      expect(Date.now() - started).toBeLessThan(1_900);
    });

    it("leaves out a link whose target does not answer, says so once, and still watches the others", async () => {
      const gcloud = path.join(root, ".config", "gcloud"),
        sandbox = macThatHolds(policy(0, [gcloud]), [gcloud]);
      await mkdir(path.join(root, "cloud-drive"));
      await symlink(path.join(root, "cloud-drive"), path.join(gcloud, "drive"));
      disk.hangs = "cloud-drive";
      await expect(sandbox.run(program(""))).resolves.toMatchObject({
        exitCode: 0,
        stderr: NOT_ALL,
      });
      await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stderr: "" });
      await expect(
        sandbox.run(program(`fs.writeFileSync("dot/files/key", "changed")`)),
      ).resolves.toMatchObject(says(CHANGED));
    });

    it.each([
      ["a link leads on out of a linked folder", "dot/files", "leads-on", "notes"],
      ["a linked folder holds the protected one", ".", undefined, undefined],
      ["a folder in it can be entered but not listed", "dot/files", "closed", undefined],
    ])(
      "says once that not everything can be checked where %s",
      async (_where, target, more, place) => {
        const gcloud = path.join(root, ".config", "gcloud"),
          sandbox = macThatHolds(policy(0, [gcloud]), [gcloud]);
        await symlink(path.join(root, target), path.join(gcloud, "more"));
        if (place !== undefined)
          await symlink(path.join(root, place), path.join(root, target, String(more)));
        if (more === "closed") await chmod(path.join(gcloud, "logs"), 0o311);
        await expect(sandbox.run(program(""))).resolves.toMatchObject(says(NOT_ALL));
        await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stderr: "" });
        await chmod(path.join(gcloud, "logs"), 0o755);
      },
    );

    it("says nothing about links to the system's own files, and looks into a closed folder of this user", async () => {
      const gcloud = path.join(root, ".config", "gcloud"),
        sandbox = macThatHolds(policy(0, [gcloud]), [gcloud]);
      await symlink("/usr/bin", path.join(gcloud, "system"));
      await symlink("/usr/bin/env", path.join(root, "dot", "files", "env"));
      await symlink(path.join(root, "dot", "files"), path.join(gcloud, "files"));
      await chmod(path.join(root, "dot", "files"), 0o555);
      await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stderr: "" });
      await expect(
        sandbox.run(program(`fs.writeFileSync("dot/files/key", "changed")`)),
      ).resolves.toMatchObject(says(CHANGED));
      await chmod(path.join(root, "dot", "files"), 0o755);
    });

    it("holds no result back for long where the disk behind a link stops to answer during the command", async () => {
      const gcloud = path.join(root, ".config", "gcloud"),
        sandbox = macThatHolds(policy(0, [gcloud]), [gcloud]);
      await symlink(path.join(root, "dot", "files"), path.join(gcloud, "files"));
      const started = Date.now(),
        running = sandbox.run(
          program(`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900)`),
        );
      await new Promise((resolve) => setTimeout(resolve, 600));
      disk.hangs = path.join("dot", "files");
      await expect(running).resolves.toMatchObject(says(NOT_ALL));
      expect(Date.now() - started).toBeLessThan(6_000);
    });

    it("refuses a command that puts another folder in the place of a held one", async () => {
      const gcloud = path.join(root, ".config", "gcloud");
      await expect(
        macThatHolds(policy(0, [gcloud]), [gcloud]).run(
          program(
            `fs.renameSync(".config", "gone"); fs.cpSync("gone", ".config", { recursive: true })`,
          ),
        ),
      ).rejects.toThrow(found(".config/gcloud"));
    });

    it("blames no command for what another program writes behind a link meanwhile, in a small folder too", async () => {
      const gcloud = path.join(root, ".config", "gcloud"),
        sandbox = macThatHolds(policy(5_000, [gcloud]), [gcloud]);
      const running = sandbox.run(
        program(`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900)`),
      );
      await new Promise((resolve) => setTimeout(resolve, 600));
      await writeFile(path.join(root, "dot", "files", "key"), "from elsewhere\n");
      await expect(running).resolves.toMatchObject(says(CHANGED));
    });

    describe("that is small, where another program writes to it while a command runs", () => {
      const quiet = program(`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900)`);
      let aws: string, npmrc: string;
      beforeEach(async () => {
        aws = path.join(root, ".aws");
        npmrc = path.join(root, ".npmrc");
        await mkdir(aws);
        await writeFile(path.join(aws, "credentials"), "mine\n");
        await writeFile(npmrc, "mine\n");
      });
      /** Runs a command that writes nothing, and `other` meanwhile. */
      const beside = async (sandbox: LocalSandbox, other: () => Promise<unknown>) => {
        const running = sandbox.run(quiet).then(
          (result) => ({ result }),
          (error: Error) => ({ refused: error.message }),
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        await other();
        return running;
      };
      const written = () => writeFile(path.join(aws, "credentials"), "from elsewhere\n");
      const replaced = async () => {
        await writeFile(`${npmrc}.new`, "from elsewhere\n");
        await rename(`${npmrc}.new`, npmrc);
      };

      it("blames no command where the kernel holds the path, and says once what changed", async () => {
        const chat = macThatHolds(policy(5_000, [aws, npmrc]), [aws, npmrc]);
        for (const [other, held] of [
          [written, ".aws"],
          [replaced, ".npmrc"],
        ] as const)
          expect(await beside(chat, other)).toMatchObject({
            result: { exitCode: 0, stdout: "3\n", stderr: changedInside(held) },
          });
        await expect(chat.run(program(""))).resolves.toMatchObject({ exitCode: 0, stderr: "" });
      });

      it("refuses the command where nothing keeps it from writing there, and in every sandbox that is not the chat's", async () => {
        const held = [aws, npmrc];
        for (const [sandbox, words] of [
          [new LocalSandbox(policy(5_000, held)), found(".aws")],
          [macThatHolds(policy(5_000, held), [npmrc]), found(".aws")],
          [macThatHolds(policy(undefined, held), held), `${DETECTED}.aws (the command ran and `],
        ] as const) {
          expect(await beside(sandbox, written)).toMatchObject({
            refused: `${words}exited 0; its changes stay)`,
          });
          await writeFile(path.join(aws, "credentials"), "mine\n");
        }
      });

      it("refuses a command that puts another folder with other contents in the place of the one around it", async () => {
        const gh = path.join(root, ".config", "gh");
        await mkdir(gh);
        await writeFile(path.join(gh, "hosts"), "mine\n");
        const chat = macThatHolds(policy(5_000, [gh]), [gh]);
        const copied = `fs.renameSync(".config", "gone" + process.pid); fs.cpSync("gone" + process.pid, ".config", { recursive: true })`;
        await expect(chat.run(program(copied))).resolves.toMatchObject({
          exitCode: 0,
          stderr: "",
        });
        await expect(
          chat.run(
            program(`${copied}; fs.writeFileSync([".config", "g" + "h", "hosts"].join("/"), "")`),
          ),
        ).rejects.toThrow(found(".config/gh"));
      });
    });

    // Each look that does not come back keeps one of Node's four file threads: with four of them the whole program stands still.
    // Tried again where a busy machine needs more than the 0.3 seconds for a link that does answer.
    it("asks two links that do not answer and no third one, until the disk answers", {
      retry: 3,
    }, async () => {
      const gcloud = path.join(root, ".config", "gcloud"),
        sandbox = macThatHolds(policy(0, [gcloud]), [gcloud]);
      const dead = ["dead-1", "dead-2", "dead-3", "dead-4", "dead-5"];
      for (const name of dead) {
        await mkdir(path.join(root, name));
        await symlink(path.join(root, name), path.join(gcloud, name));
      }
      const asked = () => disk.listed.filter((folder) => folder.includes("dead-"));
      disk.hangs = "dead-";
      await expect(sandbox.run(program(""))).resolves.toMatchObject({
        exitCode: 0,
        stderr: NOT_ALL,
      });
      await expect(sandbox.run(program(""))).resolves.toMatchObject({ exitCode: 0, stderr: "" });
      // Another chat of the same process has the same four threads.
      await macThatHolds(policy(0, [gcloud]), [gcloud]).run(program(""));
      expect(asked()).toHaveLength(2);

      const other = dead.find((name) => !asked().some((folder) => folder.endsWith(name)));
      await answers();
      await expect(
        sandbox.run(program(`fs.writeFileSync("${other}/new", "")`)),
      ).resolves.toMatchObject(says(CHANGED));
    });

    it("asks no third one either where each protected folder has one such link", async () => {
      const folders = [".aws", ".kube", ".ssh", ".gnupg"].map((folder) => path.join(root, folder));
      await mkdir(path.join(root, "far"));
      for (const folder of folders) {
        await mkdir(folder);
        await symlink(path.join(root, "far"), path.join(folder, "dead-link"));
      }
      disk.hangs = "dead-link";
      await expect(
        macThatHolds(policy(200, folders), folders).run(program("")),
      ).resolves.toMatchObject({ exitCode: 0 });
      expect(disk.waiting.length).toBeLessThanOrEqual(2);
    });

    // The look at the second folder takes a millisecond or two: tried again where a busy machine took all of its time.
    it("takes no look away from the folders after it, also when the kernel holds them", {
      retry: 3,
    }, async () => {
      // A file that `stow` keeps elsewhere: the kernel's rule covers the folder of the link, and not where the link leads.
      for (const folder of [".aws", ".config/gcloud-links"]) {
        await mkdir(path.join(root, folder), { recursive: true });
        await symlink(
          path.join(root, "dot", "files", folder === ".aws" ? "aws" : "more"),
          path.join(root, folder, "credentials"),
        );
      }
      for (const name of ["aws", "more"])
        await writeFile(path.join(root, "dot", "files", name), "mine\n");
      const held = [path.join(root, ".config"), path.join(root, ".aws")];
      const change = (file: string) => program(`fs.appendFileSync("dot/files/${file}", "changed")`);
      disk.readTakesMs = 100;
      const mac = macThatHolds(
        policy(
          200,
          [".config/gcloud", ".aws"].map((folder) => path.join(root, folder)),
        ),
        held,
      );
      await expect(mac.run(change("aws"))).resolves.toMatchObject(says(changedBehind(".aws")));

      // One that is slow just now is looked at again before the next command.
      const other = macThatHolds(
        policy(
          200,
          [".config/gcloud", ".config/gcloud-links"].map((folder) => path.join(root, folder)),
        ),
        held,
      );
      await expect(other.run(program(""))).resolves.toMatchObject({ exitCode: 0 });
      disk.readTakesMs = 0;
      await expect(other.run(change("more"))).resolves.toMatchObject(
        says(changedBehind(".config/gcloud-links")),
      );
    });

    it("is still read in full by a sandbox that is not the chat's", async () => {
      disk.readTakesMs = 5;
      const sandbox = new LocalSandbox(policy(undefined));
      await sandbox.run(program(""));
      expect(readBelow("gcloud").length).toBeGreaterThanOrEqual(8);
      expect(await readFile(path.join(root, ".config", "gcloud", "logs", "a"), "utf8")).toBe(
        "log\n",
      );
    });
  },
);
