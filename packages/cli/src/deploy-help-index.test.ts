// The release-candidate walk's deploy step (RC walk R10): `omega deploy --help --all` printed its whole reference with no
// header, so a new user landed in the middle of it. The full page now opens with two fixed lines: that it is the full
// reference and how to page it, and where the short page and the environment-only page are. The reference itself keeps its
// bytes. (RC walk 16: a computed line count read 406 while the terminal showed 497 lines, and block-head titles read as
// sentence fragments, so the header names neither.) The short `omega deploy --help` page and a subcommand's --help are
// unchanged. No Docker is run and no file is read or written.
import { describe, expect, it } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

const HEADER = [
  "omega deploy: the full reference. Page through it with: omega deploy --help --all | less",
  "The short page: omega deploy --help. Environment settings only: omega deploy env --help."
];

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

async function printed(args: readonly string[]): Promise<string> {
  const run = capture();
  expect(await deployCommand(args, run.io)).toBe(0);
  expect(run.err).toEqual([]);
  expect(run.out).toHaveLength(1);
  return run.out.join("\n");
}

describe("omega deploy --help --all opens with a two-line header (RC walk R10)", () => {
  it("opens with the header, then prints the reference unchanged", async () => {
    for (const args of [["--help", "--all"], ["--all", "--help"], ["-h", "--all"], ["--help", "--full"], ["--help", "--internal"], ["--local-docker", "--help", "--all"]]) {
      expect(await printed(args), args.join(" ")).toBe([...HEADER, deployHelp()].join("\n"));
    }
  });

  it("names no line count and no computed section titles", async () => {
    const [first, second] = (await printed(["--help", "--all"])).split("\n");
    expect(first).not.toMatch(/\d+ lines/u);
    expect(second).not.toContain("·");
  });

  it("points only at pages that exist: the short page and the env page", async () => {
    expect((await printed(["--help"])).startsWith("omega deploy: bundle a Studio project")).toBe(true);
    const env = capture();
    expect(await deployCommand(["env", "--help"], env.io)).toBe(0);
    expect(env.out.join("\n").length).toBeGreaterThan(0);
  });

  it("leaves the short page and a subcommand's --help as they were", async () => {
    expect((await printed(["--help"])).startsWith("omega deploy: bundle a Studio project")).toBe(true);
    expect((await printed(["-h"])).startsWith("omega deploy: bundle a Studio project")).toBe(true);
    for (const args of [["status", "--help"], ["bundle", "-h"], ["run-history", "--all", "--help"]]) {
      expect(await printed(args), args.join(" ")).toBe(deployHelp());
    }
  });
});
