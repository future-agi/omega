// Whether a verifier's command or path reaches the grader's folder, with the Windows path rules. There is no Windows disk
// here, so every answer comes from the words alone.
import { realpathSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const realPlatform = vi.hoisted(() => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  return platform;
});
vi.mock("node:path", async (original) => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});

import { touchesGraderPath } from "./contract-verifier.js";

beforeAll(() => {
  vi.spyOn(process, "cwd").mockReturnValue(ROOT);
});
afterAll(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: realPlatform });
});

const ROOT = "C:\\work\\proj";
const touches = (text: string, grader = `${ROOT}\\tests`) =>
  touchesGraderPath(text, [grader], ROOT);

const INSIDE = [
  "tests",
  "tests\\check.py",
  "tests/check.py",
  "Tests\\Check.py",
  "src\\..\\tests\\check.py",
  "tests.\\check.py",
  "C:\\work\\proj\\tests\\check.py",
  "c:/WORK/proj/Tests/check.py",
  "\\\\?\\C:\\work\\proj\\tests\\check.py",
  "cat C:\\work\\proj\\tests\\check.py",
  'cat "c:\\work\\proj\\tests\\check.py"',
  "cat C:\\\\work\\\\proj\\\\tests\\\\check.py",
  "type c:/work/proj/tests/check.py",
  "cat /c/work/proj/tests/check.py",
  "type C:\\work\\proj\\tests.\\check.py",
  "dir C:\\work\\proj\\tests",
  "cat C:/work/proj/src/../tests/x",
  "cat C:\\work\\proj\\src\\..\\tests\\x",
  'cat "C:/work/proj/my notes/../tests/x"',
  "bash -c 'ls C:/work/proj/src/../tests; echo a'",
  "cat C:/work//proj/tests/x",
  "cat C:/work/./proj/tests/x",
  "cat //?/C:/work/proj/tests/x",
  "cat \\\\.\\C:\\work\\proj\\tests\\x",
  "cat <C:/work/proj/tests/x",
  "cat a.txt|tee C:/work/proj/tests/x",
  "cp --target=/c/work/proj/src/../tests a.txt",
  "cat C:/work/proj/a.txt C:/work/proj/src/../tests/x",
  "docker run -v C:/work/proj/tests:/x image",
  "grep -fC:/work/proj/tests/x a.txt",
];
const OUTSIDE = [
  "src\\a.txt",
  "testsuite\\a.py",
  "C:\\work\\proj\\testsuite\\a.py",
  "cat C:\\work\\proj\\testsuite\\a.py",
  "cat src\\a.txt",
  "D:\\work\\proj\\tests\\a.py",
  "cat C:/work/proj/src/../a.txt C:/work/proj/src/b",
  "cat C:/work/proj/src/../../tests/x",
  "curl http://127.0.0.1/work/proj/tests/x",
  "npm run tests",
  ".",
];

describe("the grader's folder on Windows", () => {
  it.each(INSIDE)("%s reaches it", (text) => expect(touches(text)).toBe(true));
  it.each(OUTSIDE)("%s does not", (text) => expect(touches(text)).toBe(false));
  it("reads the paths of a command from its words, without a look at the disk for each", () => {
    const disk = vi.spyOn(realpathSync, "native");
    const paths = Array.from({ length: 500 }, (_, index) => `C:/x${index}/a`).join(" ");
    expect(touchesGraderPath(`cat ${paths}`, [`${ROOT}\\tests`])).toBe(false);
    expect(touchesGraderPath(`cat ${paths} C:/work/x/../proj/tests/a`, [`${ROOT}\\tests`])).toBe(
      true,
    );
    expect(disk).not.toHaveBeenCalled();
    disk.mockRestore();
  });
  it("covers the default folder, and leaves an address that only looks like it alone", () => {
    for (const text of ["cat /tests/check.py", "ls /tests", 'cat "/tests/check.py"', "\\tests\\a"])
      expect(touches(text, "/tests"), text).toBe(true);
    for (const text of ["curl http://tests/api", "cat /testsuite/a", "ls /"])
      expect(touches(text, "/tests"), text).toBe(false);
  });
  it("covers a grader folder on another drive or a share", () => {
    for (const text of [
      "type \\\\server\\share\\x\\..\\graders\\check.py",
      "type \\\\?\\UNC\\server\\share\\graders\\check.py",
      "cat //server/share/graders/check.py",
    ])
      expect(touches(text, "\\\\server\\share\\graders"), text).toBe(true);
    expect(touches("type d:\\graders\\check.py", "D:\\graders")).toBe(true);
    expect(touches("type \\\\server\\share\\graders\\check.py", "\\\\server\\share\\graders")).toBe(
      true,
    );
    expect(touches("\\\\SERVER\\share\\graders\\check.py", "\\\\server\\share\\graders")).toBe(
      true,
    );
  });
});
