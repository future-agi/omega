import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { initCommand } from "./init-command.js";

// Throw the very same object at the filesystem seam. Neither programmatic entry
// may replace it with a display error, swallow it, or sanitize its path/message.
const failure = vi.hoisted(() => ({
  target: "", calls: 0,
  error: Object.assign(new Error("init-left" + String.fromCodePoint(27, 10, 0x202e) + "init-right"), { code: "EACCES" })
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: (...args: Parameters<typeof actual.mkdir>) => {
    if (args[0] === failure.target) { failure.calls += 1; return Promise.reject(failure.error); }
    return actual.mkdir(...args);
  } };
});
vi.mock("./scaffold-dependencies.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./scaffold-dependencies.js")>();
  return { ...actual, scaffoldDependencyPlan: () => ({ rootPackage: "@omega/core", packageManager: "pnpm", dependencies: { "@omega/core": "file:../core" }, overrides: {}, linksLocalCheckout: true, warnings: [] }) };
});

describe("WFE-PROGRAMMATIC", () => {
  for (const [id, throughMain] of [["WFE-007", false], ["WFE-008", true]] as const) {
    it(id, async () => {
      const root = await mkdtemp(path.join(tmpdir(), "omega-wfe-api-"));
      const before = failure.error.message, exitCode = process.exitCode;
      failure.target = path.join(root, "left" + String.fromCodePoint(27, 10, 0x202e) + "right");
      failure.calls = 0;
      const args = ["--dir", failure.target, "--name", "Demo", "--id", "demo", "--sandbox", "none"];
      let rejected: unknown, writes = 0;
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => { writes += 1; return true; });
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => { writes += 1; return true; });
      try {
        try { if (throughMain) await main(["init", ...args]); else await initCommand(args, { pnpmVersion: () => "10.12.1" }); }
        catch (error) { rejected = error; }
      } finally { stdout.mockRestore(); stderr.mockRestore(); await rm(root, { recursive: true, force: true }); }
      expect(rejected === failure.error && failure.error.message === before && failure.error.code === "EACCES", "WFE-ORIGINAL-REJECTION-IDENTITY").toBe(true);
      expect(failure.calls === 1 && writes === 0 && process.exitCode === exitCode, "WFE-PROGRAMMATIC-NO-PRESENTATION").toBe(true);
    }, 120_000);
  }
});
