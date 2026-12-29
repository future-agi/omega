import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ programs: 0 }));
vi.mock("../own-programs.js", async (original) => {
  const real = await original<typeof import("../own-programs.js")>();
  return {
    ...real,
    execFileSync: (...given: Parameters<typeof real.execFileSync>) => {
      held.programs += 1;
      return real.execFileSync(...given);
    },
  };
});
const { detectInstallMethod, detectInstallMethodBehind } = await import("./update-command.js");

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-method-")));
  held.programs = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** An entry in `packages/cli/dist` of `root`, and `git init` when it is a checkout. */
function entry(isCheckout: boolean): string {
  const dir = path.join(root, "packages/cli/dist");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "index.js"), "");
  if (isCheckout) execFileSync("git", ["init", "-q", root]);
  return path.join(dir, "index.js");
}

it.each([true, false])(
  "says the same as asking at once, and holds the event loop for no program (a checkout: %s)",
  async (isCheckout) => {
    const file = entry(isCheckout);
    const behind = await detectInstallMethodBehind(file);
    expect(held.programs).toBe(0);
    expect(behind).toEqual(detectInstallMethod(file));
    expect(held.programs).toBeGreaterThan(0);
    expect(behind.kind).toBe(isCheckout ? "git-checkout" : "unknown");
  },
);

it("knows nothing without an entry", async () => {
  expect(await detectInstallMethodBehind("")).toEqual({ kind: "unknown" });
});
