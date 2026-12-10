// The project the delegated-work examples change: a small shop library in a temporary git
// repository. Each module has a check script, and test/receipt.js checks the two modules together,
// so `node check.js` is the whole suite and a lane's own check is one file.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const SHOP_FILES: Readonly<Record<string, string>> = {
  "package.json": '{ "type": "module" }\n',
  "src/price.js": [
    "export function total(items) {",
    "  return items.reduce((sum, item) => sum + item.cents * item.qty, 0);",
    "}",
    ""
  ].join("\n"),
  "src/format.js": [
    "export function money(cents) {",
    "  return (cents / 100).toFixed(2);",
    "}",
    ""
  ].join("\n"),
  "test/price.js": [
    'import assert from "node:assert/strict";',
    'import { total } from "../src/price.js";',
    "assert.equal(total([{ cents: 250, qty: 2 }]), 500);",
    ""
  ].join("\n"),
  "test/format.js": [
    'import assert from "node:assert/strict";',
    'import { money } from "../src/format.js";',
    'assert.equal(money(1234), "12.34");',
    ""
  ].join("\n"),
  "test/receipt.js": [
    'import assert from "node:assert/strict";',
    'import { money } from "../src/format.js";',
    'import { total } from "../src/price.js";',
    'assert.equal(money(total([{ cents: 250, qty: 2 }])), "5.00");',
    ""
  ].join("\n"),
  "check.js": [
    'import { readdirSync } from "node:fs";',
    'for (const file of readdirSync("test").sort()) await import(`./test/${file}`);',
    'console.log("all checks passed");',
    ""
  ].join("\n")
};

export interface Shop {
  /** The temporary directory that holds the repository, the lane worktrees and the merge area. */
  readonly root: string;
  /** The canonical repository, on branch main. */
  readonly repo: string;
}

const HOME = realpathSync(mkdtempSync(join(tmpdir(), "omega-shop-home-")));

/**
 * Run git with a fixed identity, no signing, and none of your own git configuration: a private
 * HOME, no system config, and only PATH from your environment.
 */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c", "user.name=Lead",
      "-c", "user.email=lead@example.invalid",
      "-c", "commit.gpgsign=false",
      "-c", "init.defaultBranch=main",
      // No background maintenance: after a commit, git starts a detached `git maintenance run --auto` that holds
      // .git/objects/maintenance.lock while a merge-back may be copying the repository, .git included.
      "-c", "maintenance.auto=false",
      "-c", "gc.auto=0",
      ...args
    ],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME, GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
}

/** Create the shop repository with one commit on main. */
export function createShop(): Shop {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-shop-")));
  const repo = join(root, "shop");
  for (const [path, content] of Object.entries(SHOP_FILES)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Shop library");
  return { root, repo };
}
