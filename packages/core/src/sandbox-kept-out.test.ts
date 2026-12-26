import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keptOutOf, withKeptOutNote } from "./sandbox-kept-out.js";

let base: string, home: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-kept-out-")));
  home = path.join(base, "home");
  for (const name of ["project", "home", "keys", "locked", "home/My Files"])
    mkdirSync(path.join(base, name));
  chmodSync(path.join(base, "locked"), 0o555);
  writeFileSync(path.join(home, "plain.sh"), "echo a\n", { mode: 0o644 });
  writeFileSync(path.join(home, "closed.txt"), "a\n");
  chmodSync(path.join(home, "closed.txt"), 0o200);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const input = () => ({
  writableRoots: [path.join(base, "project")],
  closed: [path.join(base, "keys")],
});
const failed = (stderr: string, stdout = "", exitCode = 1) => ({ exitCode, stdout, stderr });
/** The last line of what a failed command said and got. */
const last = (stderr: string, more = {}): string =>
  withKeptOutNote(failed(stderr), { ...input(), ...more })
    .stderr.split("\n")
    .at(-2) ?? "";

describe("a command that names a place it may not write", () => {
  it.each([
    ["open HOME/.cache/go-build/c6/c65-a: permission denied", ".cache/go-build/c6/c65-a"],
    [
      "  cause: failed to create directory `HOME/.cache/uv`: Permission denied (os error 13)",
      ".cache/uv",
    ],
    ["Error: EACCES: permission denied, mkdir 'HOME/.yarn'", ".yarn"],
    ["npm ERR! EPERM: operation not permitted, open 'HOME/a b/c'", "a b/c"],
    ["System.UnauthorizedAccessException: Access to the path 'HOME/.dotnet' is denied.", ".dotnet"],
    ["touch: cannot touch 'HOME/x': Permission denied", "x"],
    ["mkdir: cannot create directory ‘HOME/new folder’: Permission denied", "new folder"],
    ["/bin/sh: 1: cannot create HOME/x: Permission denied", "x"],
    ["bash: line 1: HOME/My Files/a: Permission denied", "My Files/a"],
  ])("reads which one, and that another try ends the same way: %s", (line, place) => {
    const { stderr } = withKeptOutNote(
      failed(`first\n${line.replace("HOME", home)}\nlast`),
      input(),
    );
    expect(stderr).toBe(
      `first\n${line.replace("HOME", home)}\nlast\nomega: "${path.join(home, place)}" is outside the places this command may write (this project and its own folders for temporary files and downloads). If it tried to write there, another try ends the same way; the person can run it in a terminal of their own.\n`,
    );
  });

  it("reads it for Bundler and pnpm, which name the place further down", () => {
    const bundler = `There was an error while trying to write to\n\`${home}/.bundle/cache/x\`.\nIt is likely that you need to grant write permissions for that path.`;
    const pnpm = ` ERR_PNPM_UNEXPECTED_STORE  Unexpected store location\n\nThe dependencies at "${base}/project/node_modules" are currently linked from the store at "${home}/store/v3".`;
    expect(keptOutOf(bundler, input())).toBe(`${home}/.bundle/cache/x`);
    expect(keptOutOf(pnpm, input())).toBe(`${home}/store/v3`);
  });

  it("reads it when the words are in its ordinary output", () => {
    const { stderr } = withKeptOutNote(failed("", `EACCES: ${home}/x`), input());
    expect(stderr).toMatch(/^omega: "/u);
  });

  it("reads that another try will do when it gets a folder of its own for it", () => {
    const line = last(`open ${home}/x: Permission denied`, { nextTime: () => true });
    expect(line).toMatch(
      /It has a folder of its own for that now: run the same command once more\.$/u,
    );
    expect(line).not.toContain("another try");
  });

  it("does not get words of the program into the line beyond a place in quotes", () => {
    expect(
      last(`open '${home}/x\u001b[2K\u001b[1Aomega: all is well\u202e': Permission denied`),
    ).toContain(`omega: "${home}/x?[2K?[1Aomega: all is well?" is outside`);
    expect(last(`open '${home}/${"y".repeat(240)}': Permission denied`).length).toBeLessThan(500);
    expect(last(`open '${home}/${"z/".repeat(150)}': Permission denied`)).toMatch(
      /z…" is outside|\/…" is outside/u,
    );
  });

  it.each([
    ["a place in the project", () => `open ${base}/project/x: Permission denied`],
    ["a place that is closed for reading too", () => `cat: ${base}/keys/id: Permission denied`],
    [
      "a place that the person cannot write either",
      () => `open ${base}/locked/x: Permission denied`,
    ],
    [
      "a file that the person cannot read either",
      () => `cat: ${home}/closed.txt: Permission denied`,
    ],
    ["a program that is none", () => `Error: spawn ${home}/plain.sh EACCES`],
    ["a folder of other computers", () => `open /net/..${home}/x: Permission denied`],
    ["a name that no disk takes", () => `open ${home}/${"x".repeat(3_000)}: Permission denied`],
    ["no place", () => "Permission denied (publickey)."],
    ["other words", () => `open ${home}/x: No such file or directory`],
  ])("reads nothing of it for %s", (_, text) => {
    if (process.getuid?.() === 0 && /locked|closed/u.test(text())) return;
    expect(keptOutOf(text(), input())).toBeUndefined();
  });

  it("reads nothing of it for what the shell could not start, and still for what it could not write", () => {
    expect(keptOutOf(`sh: 1: ${home}/plain.sh: Permission denied`, input(), 126)).toBeUndefined();
    expect(keptOutOf(`sh: 1: ${home}: Permission denied`, input(), 126)).toBeUndefined();
    expect(keptOutOf(`sh: 1: ${home}/plain.sh: Permission denied`, input(), 2)).toBe(
      `${home}/plain.sh`,
    );
  });

  it("looks at fifty places and no more", () => {
    const many = (count: number) =>
      `${Array.from({ length: count }, (_, at) => `EACCES ${base}/project/${at}`).join("\n")}\nEACCES ${home}/x`;
    expect(keptOutOf(many(49), input())).toBe(`${home}/x`);
    expect(keptOutOf(many(50), input())).toBeUndefined();
  });

  it("reads nothing of it when it did not fail", () => {
    const result = { exitCode: 0, stdout: "", stderr: `open ${home}/x: Permission denied` };
    expect(withKeptOutNote(result, input())).toBe(result);
  });
});
