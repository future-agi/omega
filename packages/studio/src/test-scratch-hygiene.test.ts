// The export-rules suite makes its scratch project inside this package (it needs the built dependency closure), so
// that scratch must be ignored and never tracked: it holds absolute paths of the machine that ran the suite.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const studio = fileURLToPath(new URL("..", import.meta.url));
const git = (...args: string[]) => execFileSync("git", args, { cwd: studio, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const inCheckout = (() => { try { return git("rev-parse", "--is-inside-work-tree").trim() === "true"; } catch { return false; } })();

// A source export without git has nothing tracked to check; the repository-hygiene gate covers checkouts too.
it.skipIf(!inCheckout)("keeps the export-rules scratch directories ignored and untracked", () => {
  expect(git("ls-files", "--", ".g1-export-rules-*").trim()).toBe("");
  expect(git("check-ignore", "--no-index", ".g1-export-rules-probe/setup/entry.mjs").trim()).toBe(".g1-export-rules-probe/setup/entry.mjs");
});
