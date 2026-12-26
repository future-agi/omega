/** A file that a person has opened with a yes: the command may write this one, and nothing else changes. */
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox, type SandboxRunCommand } from "./sandbox.js";
import { resolveSandboxShellConfinement } from "./sandbox-shell-confinement.js";

const OPENED = Symbol.for("omega.sandbox.opened-files");
let base: string, sandbox: LocalSandbox;
beforeEach(() => {
  // Not in a folder for temporary files: a held command has its own.
  base = realpathSync(
    mkdtempSync(path.join(import.meta.dirname, "..", "node_modules", ".omega-opened-")),
  );
  mkdirSync(path.join(base, "project"));
  writeFileSync(path.join(base, "a.txt"), "a\n");
  writeFileSync(path.join(base, "b.txt"), "b\n");
  sandbox = new LocalSandbox({
    mode: "local",
    root: path.join(base, "project"),
    confineShell: "auto",
  });
});
afterEach(async () => {
  await sandbox.dispose();
  rmSync(base, { recursive: true });
});
/** As the chat gives it: the file with its device and number. */
const as = (file: string) => {
  const { dev, ino } = lstatSync(file, { bigint: true });
  return { file, id: `${dev}:${ino}` };
};
const isHeld = (): boolean => sandbox.describeConfinement().shell.writeConfinement === "enforced";
const run = async (line: string, opened?: unknown, how: "own" | "inherited" = "own") => {
  const command: SandboxRunCommand = { command: "/bin/sh", args: ["-c", line] };
  const given = { [OPENED]: opened };
  return sandbox.run(
    opened === undefined
      ? command
      : how === "own"
        ? { ...command, ...given }
        : Object.assign(Object.create(given) as object, command),
  );
};

describe.skipIf(process.platform === "win32")("files that a yes has opened", () => {
  it("can be written by this one command, and nothing beside them", async () => {
    if (!isHeld()) return;
    const [a, b] = [path.join(base, "a.txt"), path.join(base, "b.txt")];
    await run("true"); // the first command also gets a folder for temporary files
    const roots = sandbox.describeConfinement().shell.writableRoots;
    expect((await run(`echo more >> ${a}`, [as(a)])).exitCode).toBe(0);
    expect(readFileSync(a, "utf8")).toBe("a\nmore\n");
    expect((await run(`echo more >> ${b}`, [as(a)])).exitCode).not.toBe(0);
    expect((await run(`echo x > ${base}/new.txt`, [as(a)])).exitCode).not.toBe(0);
    expect((await run(`rm ${a}`, [as(a)]).catch(() => ({ exitCode: 1 }))).exitCode).not.toBe(0);
    expect((await run(`echo again >> ${a}`)).exitCode).not.toBe(0);
    expect([readFileSync(a, "utf8"), readFileSync(b, "utf8")]).toEqual(["a\nmore\n", "b\n"]);
    expect(sandbox.describeConfinement().shell.writableRoots).toEqual(roots);
  });

  it("are only those that the command itself carries, with whole paths", async () => {
    if (!isHeld()) return;
    const a = path.join(base, "a.txt");
    const { id } = as(a);
    expect((await run(`echo x > ${a}`, [{ file: a, id }], "inherited")).exitCode).not.toBe(0);
    for (const opened of [
      a,
      [a],
      { file: a, id },
      [{ file: "../a.txt", id }],
      [{ file: `${base}/project/../a.txt`, id }],
      [{ file: { toString: () => a }, id }],
      [Object.create({ file: a, id })],
    ])
      expect((await run(`echo x > ${a}`, opened)).exitCode, JSON.stringify(opened)).not.toBe(0);
    expect(readFileSync(a, "utf8")).toBe("a\n");
  });

  it.skipIf(process.platform !== "linux")(
    "are not what has their name by the time the command starts",
    async () => {
      if (!isHeld()) return;
      const [a, b, folder] = ["a.txt", "b.txt", "folder"].map((name) => path.join(base, name)) as [
        string,
        string,
        string,
      ];
      const [inTemp, otherInTemp] = ["linked", "secret"].map((name) =>
        path.join(realpathSync("/tmp"), `omega-opened-${process.pid}-${name}`),
      ) as [string, string];
      mkdirSync(folder);
      writeFileSync(otherInTemp, "b\n");
      // Where the command has a /tmp of its own, it must not even see the file that the link leads to.
      const hasMounts = sandbox.describeConfinement().shell.mountNamespace?.enforced === true;
      try {
        for (const [file, leadsTo, line] of [
          [a, b, `echo x >> ${a}`],
          [a, folder, `echo x > ${folder}/new.txt`],
          [inTemp, otherInTemp, `echo x >> ${inTemp}${hasMounts ? ";" : " &&"} cat ${otherInTemp}`],
        ] as const) {
          rmSync(file, { force: true });
          writeFileSync(file, "");
          const opened = as(file);
          rmSync(file);
          symlinkSync(leadsTo, file);
          const result = await run(line, [opened]).catch(() => ({ exitCode: 1, stdout: "" }));
          expect([result.exitCode === 0, result.stdout]).toEqual([false, ""]);
          rmSync(file);
          // Another file under the same name, and one that has got a second name.
          writeFileSync(file, "new\n");
          writeFileSync(`${file}.keeps-the-number`, "");
          const other = await run(`echo x >> ${file}`, [
            { ...opened, id: as(`${file}.keeps-the-number`).id },
          ]).catch(() => ({ exitCode: 1 }));
          expect(other.exitCode).not.toBe(0);
          linkSync(file, `${file}.second`);
          const second = await run(`echo x >> ${file}`, [as(file)]).catch(() => ({ exitCode: 1 }));
          expect(second.exitCode).not.toBe(0);
          expect(readFileSync(file, "utf8")).toBe("new\n");
          for (const end of [".second", ".keeps-the-number"]) rmSync(`${file}${end}`);
        }
        expect([readFileSync(b, "utf8"), readFileSync(otherInTemp, "utf8")]).toEqual([
          "b\n",
          "b\n",
        ]);
        expect(readdirSync(folder)).toEqual([]);
      } finally {
        for (const file of [inTemp, otherInTemp]) rmSync(file, { force: true });
      }
    },
  );

  it("can lie in the folder for temporary files, whose other files stay away from the command", async () => {
    if (!isHeld()) return;
    const [one, other] = ["one", "other"].map((name) =>
      path.join(realpathSync("/tmp"), `omega-opened-${process.pid}-${name}`),
    ) as [string, string];
    try {
      writeFileSync(one, "");
      writeFileSync(other, "");
      expect((await run(`echo x > ${one}`, [as(one)])).exitCode).toBe(0);
      expect(readFileSync(one, "utf8")).toBe("x\n");
      await run(`echo x > ${other}`, [as(one)]);
      expect(readFileSync(other, "utf8")).toBe("");
      expect(existsSync(one)).toBe(true);
    } finally {
      for (const file of [one, other]) rmSync(file, { force: true });
    }
  });
});

it("names one file, and not its folder, in the rules of macOS", () => {
  const [file, root] = [path.join(base, "new.txt"), path.join(base, "project")];
  const { active, mechanism, writableRoots, profile } = resolveSandboxShellConfinement({
    mode: "auto",
    platform: "darwin",
    hasExecutable: () => true,
    homeDirectory: path.join(base, "home"),
    root,
    scratchDirectories: [],
    extraWritablePaths: [file],
  });
  expect({ active, mechanism, writableRoots }).toEqual({
    active: true,
    mechanism: "macos-seatbelt",
    writableRoots: [file, root],
  });
  expect(profile).toContain(`(subpath "${file}")`);
  expect(profile).not.toContain(`(subpath "${base}")`);
});
