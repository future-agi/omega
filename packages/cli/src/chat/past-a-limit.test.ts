import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { splitAdvice } from "./past-a-limit.js";

const folders = Array.from({ length: 300 }, (_, i) => `packages/p${i}`);
let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-limit-")));
  for (const folder of folders) mkdirSync(path.join(root, folder), { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const advice = async (line: string): Promise<string> => {
  const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { forbiddenPaths: ["keys"] } });
  return splitAdvice(await sandbox.inspectCommand({ command: "bash", args: ["-c", line] }));
};

describe("a line past a limit of the check, where nobody can be asked", { timeout: 30_000 }, () => {
  const loop = (body: string, count: number): string =>
    `for d in ${folders.slice(0, count).join(" ")}; do ${body}; done; cat README.md`;
  const long = "cd $d && npm test && cd ../..";

  it("is told the limit and how to write it", async () => {
    const said = await advice(loop(long, 300));
    expect(said).toMatch(
      /more (?:folders than the guard follows in|paths than the guard reads for) one line/,
    );
    expect(said).toContain("split the line into several commands");
    expect(said).toContain("(cd folder && command)");
  });

  it("runs when it is written so", async () => {
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { forbiddenPaths: ["keys"] },
    });
    for (const line of [loop(long, 100), loop("(cd $d && npm test)", 300)]) {
      const { refusal, unresolved } = await sandbox.inspectCommand({
        command: "bash",
        args: ["-c", line],
      });
      expect([refusal, unresolved]).toEqual([undefined, []]);
    }
  });

  it("is not told so for another reason", async () => {
    expect(await advice('cd "$1"; cat x')).toBe("");
    expect(await advice("ls")).toBe("");
    expect(await advice(`${loop(long, 300)}; eval "$1"`)).toBe("");
  });
});
