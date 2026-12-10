import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { initSmallerDirPath } from "./init-command.js";

// The Python starter hint names `<dir>-py` as a clean path: relative when it is at most one level out of the current folder,
// else absolute, never a run of ../ segments.
afterEach(() => { vi.restoreAllMocks(); });
it("a target far outside the current folder is printed as its absolute path", () => {
  vi.spyOn(process, "cwd").mockReturnValue("/home/someone/projects/omega/packages/cli");
  expect(initSmallerDirPath("/tmp/qaw2/demo")).toBe(path.resolve("/tmp/qaw2/demo-py"));
});
it("a target in or next to the current folder keeps its short relative path", () => {
  vi.spyOn(process, "cwd").mockReturnValue("/tmp/qaw2");
  expect(initSmallerDirPath("/tmp/qaw2/demo")).toBe("demo-py");
  vi.spyOn(process, "cwd").mockReturnValue("/tmp/qaw2/other");
  expect(initSmallerDirPath("/tmp/qaw2/demo")).toBe(path.join("..", "demo-py"));
});
