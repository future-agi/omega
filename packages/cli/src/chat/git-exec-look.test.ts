/** On Windows git waits for the end of a look through a project that nobody trusts yet. The look is played here; on a real computer it was seen with 8,000 folders. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execGit } from "./git-exec.js";

const look = vi.hoisted(() => ({ asked: 0, ends: 4 }));
vi.mock("../own-programs.js", async (original) => ({
  ...(await original<typeof import("../own-programs.js")>()),
  gitWith: () => ((look.asked += 1) <= look.ends ? "looking" : "open"),
}));

let repo = "";
beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "omega-git-look-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  Object.assign(look, { asked: 0, ends: 4 });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

it("waits for the end of the look, and then runs", async () => {
  const said = await execGit(["rev-parse", "--is-inside-work-tree"], {
    cwd: repo,
    timeoutMs: 10_000,
  });
  expect(said.trim()).toBe("true");
  expect(look.asked).toBeGreaterThan(look.ends);
});

it("does not wait longer than the person does", async () => {
  look.ends = Number.POSITIVE_INFINITY;
  const stop = new AbortController();
  const running = execGit(["status"], { cwd: repo, timeoutMs: 10_000, signal: stop.signal });
  setTimeout(() => stop.abort(), 60);
  await expect(running).rejects.toThrow();
  expect(look.asked).toBeLessThan(100);
});
