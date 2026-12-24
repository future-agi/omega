/** Loops that go into many folders: which of them are checked to the end, and what that costs. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { guardShellCommand } from "./shell-line-guard.js";

let root: string;
const packages = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `packages/p${i}`);

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-many-folders-")));
  for (const folder of ["keys", "docs", "real", ...packages(20)])
    mkdirSync(path.join(root, folder), { recursive: true });
  writeFileSync(path.join(root, "keys/k"), "test\n");
  symlinkSync(path.join(root, "real"), path.join(root, "link"), "junction");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function answer(line: string, forbiddenPaths = ["keys/k"]): Promise<string> {
  const antiLeak = { forbiddenPaths, forbiddenNames: [".env"] };
  const sandbox = new LocalSandbox({ mode: "local", root, antiLeak });
  const said = await sandbox.inspectCommand({ command: "bash", args: ["-c", line] });
  return said.refusal ?? (said.unresolved.length > 0 ? "asked" : "clean");
}

const forms: Readonly<Record<string, (names: readonly string[]) => string>> = {
  "a command in brackets": (names) => `for d in ${names.join(" ")}; do (cd $d && ls); done`,
  "a program in brackets": (names) => `for d in ${names.join(" ")}; do (cd $d && npm test); done`,
  "there and back": (names) => `for d in ${names.join(" ")}; do cd $d; npm test; cd ../..; done`,
  "single commands": (names) => names.map((d) => `(cd ${d} && npm test)`).join("; "),
};

describe("a line that goes into many folders", () => {
  it.each(Object.entries(forms))("is checked to its end: %s", async (_name, form) => {
    for (const count of [3, 11, 14, 20]) {
      expect(await answer(form(packages(count))), `${count}`).toBe("clean");
      expect(await answer(`${form(packages(count))}; cat keys/k`), `${count}`).toContain("keys/k");
    }
  });

  it.each(Object.entries(forms))("costs in proportion: %s", async (_name, form) => {
    const compared = async (count: number): Promise<number> => {
      let calls = 0;
      await guardShellCommand(["bash", "-c", form(packages(count))], {
        root,
        cwd: root,
        env: {},
        denylist: [],
        deniedProgram: () => false,
        protectedTargets: [{ path: path.join(root, "keys/k"), matched: "keys/k" }],
        protectedPathOf: async () => {
          calls += 1;
          return undefined;
        },
      });
      return calls;
    };
    expect(await compared(10)).toBeLessThan(12 * (await compared(5)));
  });

  it.each([
    ["one after the other", "./make; cd new; cd src; cd app; cat ../../../keys/k"],
    ["and back in steps", "./make; cd new; cd src; cd ..; cd ..; cd keys; cat k"],
    ["after others", "cd x; cd y; cd z; cd ../../..; cd new; cd src; cat ../../keys/k"],
    ["with a pattern", "./make; cd new; cd src; cat ../../ke*/k"],
  ])("is refused for a protected file, from folders not there yet: %s", async (_name, line) => {
    expect(await answer(line)).toContain("keys/k");
  });

  it("is refused for a file protected in a folder that is not there yet", async () => {
    const line = "cd x; cd y; cd ../../new; cd src; cat value";
    expect(await answer(line, ["keys/k", "new/src/value"])).toContain("new/src/value");
  });

  it.each([
    [
      "one by one",
      "mkdir -p q real/a real/new; cd q; cd ../real/a; cd ../../real/new; echo x > value",
    ],
    ["side by side", "mkdir -p q real/a real/new; cd q; cd ../real/a; cd ../new; touch value"],
    [
      "in a loop",
      "for d in a new; do mkdir -p q real/$d; cd q; cd ../real/$d; echo x > value; cd ../..; done",
    ],
    [
      "through the link",
      "mkdir -p q real/a real/new; cd q; cd ../link/a; cd ../new; echo x > value",
    ],
  ])("is refused for a file protected through a link, %s", async (_name, line) => {
    for (const listed of ["link/new/value", "real/new/value"])
      expect(await answer(line, [listed]), listed).toContain(`${listed}`);
  });
});
