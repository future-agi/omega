import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { markerDirs, markSession } from "./session-marker.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("marks the copy a process runs from, and npm's copy around a ready one, until the process ends", () => {
  const live = mkdtempSync(path.join(os.tmpdir(), "omega-marker-"));
  roots.push(live);
  const copy = path.join(
    live,
    ".omega-ready",
    "1.1.0-abcdef",
    "lib",
    "node_modules",
    "@future-agi",
    "omega",
  );
  mkdirSync(copy, { recursive: true });
  expect(markerDirs(copy)).toEqual([
    path.join(copy, ".omega-sessions"),
    path.join(live, ".omega-sessions"),
  ]);
  expect(markerDirs(live)).toEqual([path.join(live, ".omega-sessions")]);
  const atExit: Array<() => void> = [];
  vi.spyOn(process, "once").mockImplementation(((event: string, run: () => void) => {
    if (event === "exit") atExit.push(run);
    return process;
  }) as never);
  markSession(path.join(copy, "omega.mjs"));
  for (const dir of markerDirs(copy)) expect(readdirSync(dir)).toEqual([String(process.pid)]);
  for (const run of atExit) run();
  for (const dir of markerDirs(copy)) expect(readdirSync(dir)).toEqual([]);
});

it("writes nothing for a source checkout, and nothing it cannot write stops the process", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-marker-"));
  roots.push(root);
  markSession(path.join(root, "index.js"));
  expect(existsSync(path.join(root, ".omega-sessions"))).toBe(false);
  const title = process.title;
  chmodSync(root, 0o555);
  try {
    expect(() => markSession(path.join(root, "omega.mjs"))).not.toThrow();
    if (process.getuid?.() !== 0) expect(process.title).toMatch(/^omega \//u); // and names the copy, as the launcher does
  } finally {
    process.title = title;
    chmodSync(root, 0o755);
  }
});

it("makes its folder as open as the package, and never follows a link at its path", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-marker-"));
  roots.push(root);
  chmodSync(root, 0o775);
  markSession(path.join(root, "omega.mjs"));
  const [dir] = markerDirs(root);
  expect(statSync(dir!).mode & 0o777).toBe(0o775);
  const file = path.join(dir!, String(process.pid));
  const keep = path.join(root, "keep.txt");
  writeFileSync(keep, "keep me");
  rmSync(file);
  symlinkSync(keep, file);
  markSession(path.join(root, "omega.mjs"));
  expect([lstatSync(file).isFile(), readFileSync(keep, "utf8")]).toEqual([true, "keep me"]);
});
