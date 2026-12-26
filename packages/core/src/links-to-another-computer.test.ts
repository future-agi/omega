/**
 * A link on this computer that leads to another one is read, and nobody asks about a path behind it: Windows signs in there as
 * soon as somebody does. The disk of a Windows computer is played, and every question behind such a link is noted.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asked, drive } from "./windows-disk.test-helper.js";

const host = vi.hoisted(() => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  const followed: string[] = [];
  /** `disk`, with a note of each question that Windows would answer by asking behind a link of `LINKS`. */
  const noted = (disk: Record<string, unknown>): Record<string, unknown> => {
    const note = (name: string, call: (...args: unknown[]) => unknown) =>
      Object.assign((...args: unknown[]) => {
        const place = String(args[0]).replaceAll("/", "\\").toLowerCase();
        const [, below] = /^c:\\work\\project\\(?:far|chain|docs\\far|\.env)(\\.*)?$/.exec(
          place,
        ) ?? [""];
        const isItself = below === undefined && /^(?:lstat|readlink)/.test(name);
        if (/^c:\\work\\project\\(?:far|chain|docs\\far|\.env)(?:\\|$)/.test(place) && !isItself)
          followed.push(`${name} ${place}`);
        return call(...args);
      }, call);
    const asks =
      /^(?:stat|lstat|realpath|open|opendir|readFile|readdir|access|exists|readlink)(?:Sync)?$/;
    for (const [name, call] of Object.entries(disk))
      if (asks.test(name) && typeof call === "function") {
        const seen = note(name, call as never) as { native?: unknown };
        if ("native" in call) seen.native = note(name, call.native as never);
        disk[name] = seen;
      }
    return { ...disk, default: disk };
  };
  return { platform, followed, noted };
});
vi.mock("node:path", async (original) => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:fs", async (original) => {
  const { onWindowsDisk } = await import("./windows-disk.test-helper.js");
  return host.noted(onWindowsDisk(await original<object>()));
});
vi.mock("node:fs/promises", async (original) => {
  const { onWindowsDisk } = await import("./windows-disk.test-helper.js");
  return host.noted(onWindowsDisk(await original<object>()));
});

import { isPathInsideRoot } from "./path-containment.js";
import { PathReads } from "./path-lookups.js";
import { LocalSandbox } from "./sandbox.js";

const root = "C:\\work\\project";
// The real one: what stands in a link is not a path of this disk.
const { symlinkSync } = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const onHost = (place: string): string => `${drive}/${place.slice(3).replaceAll("\\", "/")}`;
// On Windows itself the real disk would answer, and the network with it.
if (host.platform !== "win32") {
  mkdirSync(`${root}\\docs`, { recursive: true });
  writeFileSync(`${root}\\docs\\a.md`, "text\n");
  symlinkSync("\\\\server\\share", onHost(`${root}\\far`));
  symlinkSync("\\??\\UNC\\server\\share\\docs", onHost(`${root}\\docs\\far`));
  symlinkSync("\\\\server\\share\\env", onHost(`${root}\\.env`));
  symlinkSync("far\\deep", onHost(`${root}\\chain`));
  symlinkSync("docs", onHost(`${root}\\near`));
}

const sandbox = (): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    commandDenylist: ["shutdown"],
    antiLeak: {
      forbiddenPaths: [".env", "C:\\home\\.ssh"],
      forbiddenNames: [".env"],
      readOnlyPaths: [".omega"],
    },
  });

beforeEach(() => {
  asked.length = 0;
  host.followed.length = 0;
  vi.spyOn(process, "cwd").mockReturnValue(root);
});
afterAll(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: host.platform });
  rmSync(drive, { recursive: true, force: true });
});

const PLACES = ["far", "far\\x.txt", "docs/far/a.md", "chain\\x", "near\\far\\a.md", ".env"];

describe.skipIf(host.platform === "win32")(
  "a link in the project that leads to another computer",
  () => {
    it.each(PLACES)("counts as outside the project, without a look: %s", async (place) => {
      const absolute = `${root}\\${place.replaceAll("/", "\\")}`;
      expect(isPathInsideRoot(root, absolute)).toBe(false);
      for (const remember of [true, false]) {
        const reads = new PathReads(remember);
        expect(await reads.inside(root, absolute)).toBe(false);
        expect(await reads.realPath(absolute)).toMatch(/^\\\\(?:\?\\UNC\\)?server\\share/);
      }
      const files = sandbox();
      await expect(files.readFile(place)).rejects.toThrow();
      await expect(files.listEntries(place)).rejects.toThrow();
      await expect(files.writeFile(place, "x")).rejects.toThrow();
      expect(host.followed).toEqual([]);
      expect(asked).toEqual([]);
    });

    it.each([
      "cat @",
      "ls -la @ docs",
      "cp @ b.txt",
      "echo x > @",
      "cd @ && cat a",
      "cat @/*",
      "node @",
      "for f in @/*; do cat $f; done",
    ])("gets no look from the check of the line %s", async (line) => {
      for (const place of PLACES.map((name) => name.replaceAll("\\", "/")))
        await sandbox().inspectCommand({ command: "bash", args: ["-c", line.replace("@", place)] });
      expect(host.followed).toEqual([]);
      expect(asked).toEqual([]);
    });

    it("is asked about where a program goes through the folder and opens what its links lead to", async () => {
      const asks = async (line: string): Promise<string> => {
        const read = await sandbox().inspectCommand({ command: "bash", args: ["-c", line] });
        return (read?.unresolved ?? []).map(({ detail }) => detail).join("; ");
      };
      for (const line of ["grep -R text .", "grep -R text docs"])
        expect(await asks(line), line).toContain("leads to another computer");
      for (const line of [
        "grep -r text .",
        "ls -R",
        "npm test",
        "find . -name a.md",
        "cat docs/*.md",
      ])
        expect(await asks(line), line).not.toContain("another computer");
      expect(host.followed).toEqual([]);
      expect(asked).toEqual([]);
    });

    it("counts as outside behind a long row of links too, as far as Windows follows one", () => {
      const row = (count: number, end: string): string => {
        for (let at = 0; at < count; at += 1)
          symlinkSync(
            at === count - 1 ? end : `r${count}-${at + 1}`,
            onHost(`${root}\\r${count}-${at}`),
          );
        return `${root}\\r${count}-0\\a.md`;
      };
      expect(isPathInsideRoot(root, row(41, "\\\\server\\share"))).toBe(false);
      expect(isPathInsideRoot(root, row(63, "\\\\server\\share"))).toBe(false);
      expect(isPathInsideRoot(root, row(39, "docs"))).toBe(true);
      expect(host.followed).toEqual([]);
    });

    it("changes nothing for what lies beside it", async () => {
      expect(isPathInsideRoot(root, `${root}\\near\\a.md`)).toBe(true);
      expect(await sandbox().readFile("near/a.md")).toBe("text\n");
      expect(host.followed).toEqual([]);
    });
  },
);
