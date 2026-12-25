import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let root = "";
let sandbox: LocalSandbox;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-filled-words-"));
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: root },
    antiLeak: { forbiddenPaths: ["closed"] },
  });
});
afterAll(async () => {
  await sandbox.dispose();
  await rm(root, { recursive: true, force: true });
});
const inspect = (line: string, shell: string, ...more: [] | [string[], { filledIn: true }]) =>
  sandbox.inspectCommand({ command: shell, args: ["-c", line] }, ...more);
const filledIn = async (line: string, shell = "bash") =>
  (await inspect(line, shell, [], { filledIn: true })).filledIn;

describe("the words that the shell fills in, as `inspectCommand` tells them", () => {
  it.each([
    ["D=x; cat a /$D/f", { words: ["cat", "a", "/x/f"], at: [2], files: [] }],
    ["cat /{x,y}/f", { words: ["cat", "/x/f", "/y/f"], at: [1, 2], files: [] }],
    ["cat /x[y]/f", { words: ["cat", "/x[y]/f"], at: [1], files: [] }],
    ["D=x; cat a > /$D/f", { words: ["cat", "a"], at: [], files: ["/x/f"] }],
    ["cat $(date) {a,b}", { words: ["cat", undefined, "a", "b"], at: [2, 3], files: [] }],
  ])("%s", async (line, command) => {
    expect(await filledIn(line)).toEqual([command]);
    expect(await filledIn(line, "sh")).toEqual([command]);
  });

  it("tells each command of a loop once", async () => {
    const told = await filledIn("for d in x y x; do cat /$d/f; done");
    expect(told?.map(({ words }) => words[1])).toEqual(["/x/f", "/y/f"]);
  });

  it.each([
    "cat a /x/f '/{x,y}/f' \"/x*/f\"",
    "D=x; echo /$D/f",
    "D=x; export F=/$D/f",
    'cat "$TMPDIR/f"',
    'dd if=a "of=$TMPDIR/f"',
  ])(
    "tells nothing where the line says it all, or the word opens nothing else: %s",
    async (line) => {
      expect(await filledIn(line)).toBeUndefined();
    },
  );

  it("tells them only when asked to, also with more allowed reads", async () => {
    const line = "D=x; cat /$D/f";
    expect(await inspect(line, "bash")).toEqual({ unresolved: [] });
    const told = await inspect(line, "bash", ["closed"], { filledIn: true });
    expect(told.filledIn).toHaveLength(1);
  });
});
