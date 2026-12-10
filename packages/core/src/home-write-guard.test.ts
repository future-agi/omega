/**
 * The home-write guard: vitest.home-guard.ts installs it for every @omega/core and @omega/cli
 * test file, so a write under the Omega home the test process started with is refused and fails the test.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { takeHomeWriteViolations, watchedOmegaDirectories } from "../../../scripts/lib/home-write-guard.mjs";

const omegaHome = watchedOmegaDirectories()[0]!;
const probe = path.join(omegaHome, "home-write-guard-probe", "never-written.json");
const refused = /^home-write guard: \w+ refused for .*, which is under the Omega home this test process started with; point OMEGA_HOME \(and OMEGA_BRAIN_DIR\) at a temporary directory in the test$/;

afterEach(() => {
  // The probes below are refused on purpose; their records must not fail this file.
  takeHomeWriteViolations();
});

describe("the home-write guard", () => {
  it("watches <HOME>/.omega and the OMEGA_HOME and OMEGA_BRAIN_DIR a process starts with", () => {
    expect(watchedOmegaDirectories({ HOME: "/home/dev" })).toContain(path.resolve("/home/dev/.omega"));
    const dirs = watchedOmegaDirectories({ HOME: "/home/dev", OMEGA_HOME: "/srv/omega", OMEGA_BRAIN_DIR: "/srv/brain" });
    expect(dirs).toEqual(expect.arrayContaining([path.resolve("/home/dev/.omega"), path.resolve("/srv/omega"), path.resolve("/srv/brain")]));
  });

  it("refuses and records a write under the Omega home, through every import form, and writes nothing", async () => {
    const existedBefore = existsSync(path.dirname(probe));
    expect(() => writeFileSync(probe, "{}")).toThrow(refused);
    expect(() => appendFileSync(probe, "{}")).toThrow(refused);
    expect(() => mkdirSync(path.dirname(probe), { recursive: true })).toThrow(refused);
    expect(() => openSync(probe, "w")).toThrow(refused);
    expect(() => rmSync(path.dirname(probe), { recursive: true, force: true })).toThrow(refused);
    await expect(writeFile(probe, "{}")).rejects.toThrow(refused);
    await expect(mkdir(path.dirname(probe), { recursive: true })).rejects.toThrow(refused);
    expect(takeHomeWriteViolations().map((v) => v.fn)).toEqual(["writeFileSync", "appendFileSync", "mkdirSync", "openSync", "rmSync", "writeFile", "mkdir"]);
    expect(existsSync(path.dirname(probe))).toBe(existedBefore);
  });

  it("lets a test write its own temporary directory, and read anywhere", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-home-guard-"));
    try {
      writeFileSync(path.join(dir, "ok.json"), "{}");
      expect(readFileSync(path.join(dir, "ok.json"), "utf8")).toBe("{}");
      expect(takeHomeWriteViolations()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
