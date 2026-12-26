/** One check of a command asks the disk about a path once, and no check uses what another one read. A Windows disk, on every system. */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asked, drive, volume } from "./windows-disk.test-helper.js";

const host = vi.hoisted(() => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  return { platform, looked: [] as string[] };
});
vi.mock("node:path", async (original) => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:fs", async (original) => {
  const { onWindowsDisk } = await import("./windows-disk.test-helper.js");
  const disk = onWindowsDisk(await original<object>());
  const sync = disk["realpathSync"] as { native: (spelling: string) => string };
  const { native } = sync;
  sync.native = (spelling) => {
    host.looked.push(spelling);
    return native(spelling);
  };
  return disk;
});
vi.mock("node:fs/promises", async (original) => {
  const { onWindowsDisk } = await import("./windows-disk.test-helper.js");
  const disk = onWindowsDisk(await original<object>());
  const real = disk["realpath"] as (spelling: string) => Promise<string>;
  disk["realpath"] = (spelling: string) => {
    host.looked.push(spelling);
    return real(spelling);
  };
  return disk;
});

import { lookupSpelling, openWorkspaceAt } from "./disk-paths.js";
import { isPathInsideRoot } from "./path-containment.js";
import { checkReadingOnce, PathReads } from "./path-lookups.js";
import { LocalSandbox } from "./sandbox.js";

const root = "C:\\work\\project";
const home = "C:\\home";
mkdirSync(`${root}\\src`, { recursive: true });
mkdirSync(`${root}-other`);
mkdirSync(home);
mkdirSync(`${root}\\secrets`);
for (const file of [`${root}\\src\\a.txt`, `${root}\\secrets\\key`, `${home}\\b.txt`]) {
  writeFileSync(file, "text\n");
}
/** `C:\...` in the folder of this computer that stands for that disk. */
const onHost = (place: string): string => `${drive}/${place.slice(3).replaceAll("\\", "/")}`;
const link = (at: string, to: string): void => {
  rmSync(at, { force: true });
  symlinkSync(onHost(to), onHost(at));
};
link(`${root}\\in`, `${root}\\src`);
link(`${root}\\out`, home);
link(`${root}\\hidden`, `${root}\\secrets`);
link(`${root}\\broken`, `${home}\\gone\\x`);
link("C:\\alias", root);

const protectedInHome = ["ssh", "aws", "config\\a", "config\\b", "config\\c\\d", "gnupg", "npmrc"];
const sandbox = (): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    commandDenylist: ["shutdown"],
    antiLeak: {
      forbiddenPaths: ["secrets", ".git", ...protectedInHome.map((name) => `${home}\\.${name}`)],
      forbiddenNames: [".env"],
      readOnlyPaths: [".omega"],
    },
  });
const inspect = (line: string) => sandbox().inspectCommand({ command: "bash", args: ["-c", line] });

beforeEach(() => {
  asked.length = 0;
  host.looked.length = 0;
  vi.spyOn(process, "cwd").mockReturnValue(root);
});
afterAll(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: host.platform });
  rmSync(drive, { recursive: true, force: true });
});

const places = [
  root,
  "c:\\WORK\\Project",
  "C:/work/project/src",
  "\\\\?\\C:\\work\\project\\src\\a.txt",
  `${volume}work\\project\\src`,
  `${root}\\src\\..\\..\\project-other`,
  `${root}-other`,
  `${root}\\in\\a.txt`,
  `${root}\\out\\b.txt`,
  `${root}\\out\\new\\file`,
  `${root}\\hidden`,
  `${root}\\broken`,
  `${root}\\broken\\below`,
  `${root}\\src\\a.txt\\below`,
  `${root}\\not\\there\\yet`,
  "C:\\alias",
  "C:\\alias\\src",
  "C:\\alias\\gone",
  "C:\\",
  "D:\\",
  "\\\\server\\share\\project",
  "\\\\server\\share\\project\\a",
  "\\\\?\\UNC\\server\\share\\project\\a",
  "\\\\.\\pipe\\a",
  `${root}\\src\\${"b\\".repeat(40)}c`,
  `${root}\\out\\${"b\\".repeat(41)}c`,
  `${root}\\src\\a.txt\\${"b\\".repeat(42)}c`,
  `${root}\\broken\\${"b\\".repeat(5)}c`,
  `D:\\${"b\\".repeat(43)}c`,
  `${root}\\src\\`,
  `${root}\\not there\\`,
  `C:\\${"a".repeat(70_000)}`,
];

describe("what a check has read", () => {
  it("compares every pair of paths as isPathInsideRoot does, and looks up none that is not", async () => {
    const reads = new PathReads(true);
    let inside = 0;
    for (const at of places) {
      for (const candidate of places) {
        asked.length = 0;
        const expected = isPathInsideRoot(at, candidate);
        const lookedUp = [...new Set(asked)].sort();
        asked.length = 0;
        const pair = `${at.slice(0, 60)} | ${candidate.slice(0, 60)}`;
        expect(await reads.inside(at, candidate), pair).toBe(expected);
        // A protected path can be a link to another computer: what lies below that place is told without a look.
        const isFar = lookupSpelling(at) === undefined;
        expect([...new Set(asked)].sort(), pair).toEqual(isFar ? [] : lookedUp);
        if (expected) inside += 1;
      }
    }
    expect(inside).toBeGreaterThan(places.length);
    expect(await reads.changed()).toBe(false);
  });

  it("is asked again before a result is used: a link that leads elsewhere by then counts", async () => {
    const at = `${root}\\moves`;
    link(at, `${root}\\src`);
    const results: boolean[] = [];
    const result = await checkReadingOnce(async (reads) => {
      results.push(await reads.inside(root, `${at}\\new`));
      link(at, home);
      results.push(await reads.inside(root, `${at}\\new`));
      return results.at(-1);
    });
    // the first check used one answer, the second one read the disk for each question
    expect(results).toEqual([true, true, false, false]);
    expect(result).toBe(false);
  });

  it("also covers a path that did not exist", async () => {
    const at = `${root}\\later`;
    rmSync(at, { force: true });
    const result = await checkReadingOnce(async (reads) => {
      const inside = await reads.inside(root, `${at}\\x`);
      link(at, home);
      return inside;
    });
    expect(result).toBe(false);
  });
});

describe("a command", () => {
  it("with a script of many slashes asks about the first missing folder, not about each one", async () => {
    const script = "ratio = 1/2 # see a/b/c\n".repeat(330);
    expect((await inspect(`cd src && python3 -c "${script}"`)).refusal).toBeUndefined();
    expect(host.looked.length).toBeLessThan(400);
  });

  it.each(["ls", "git status", "cat src/a.txt | wc -l; pwd", "git push --force"])(
    "asks about each path a few times, not once for every comparison: %s",
    async (line) => {
      expect((await inspect(line)).refusal).toBeUndefined();
      const times = new Map<string, number>();
      for (const spelling of host.looked) times.set(spelling, (times.get(spelling) ?? 0) + 1);
      const most = Math.max(...times.values());
      expect(most, JSON.stringify([...times])).toBeLessThanOrEqual(20);
      expect(host.looked.length).toBeLessThanOrEqual(times.size * 9);
    },
  );

  it.each([
    "cat secrets/key",
    "cat hidden/key",
    "cat C:/alias/secrets/key",
    "cat src/../secrets/key",
    "cat .git/config",
    "cat src/.env",
  ])("is still refused: %s", async (line) => {
    expect((await inspect(line)).refusal).toContain("anti-leak");
  });

  it("is checked anew each time: a link changed after the last check counts", async () => {
    const at = `${root}\\current`;
    link(at, `${root}\\src`);
    const same = sandbox();
    const cat = { command: "bash", args: ["-c", "cat current/key"] };
    expect((await same.inspectCommand(cat)).refusal).toBeUndefined();
    link(at, `${root}\\secrets`);
    expect((await same.inspectCommand(cat)).refusal).toContain("secrets");
    link(at, `${root}\\src`);
    expect((await same.inspectCommand(cat)).refusal).toBeUndefined();
  });
});

describe("a share a workspace was opened on", () => {
  it("is compared as before", async () => {
    openWorkspaceAt("\\\\server\\share\\project");
    const reads = new PathReads(true);
    for (const at of places.filter((place) => place.includes("server"))) {
      for (const candidate of places) {
        const pair = `${at} | ${candidate.slice(0, 60)}`;
        expect(await reads.inside(at, candidate), pair).toBe(isPathInsideRoot(at, candidate));
      }
    }
  });
});
