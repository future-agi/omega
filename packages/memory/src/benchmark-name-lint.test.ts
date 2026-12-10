import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkFile, inLintScope, parseSums } from "./benchmark-name-lint.test-support.js";

// Hash-only lint: no test fixture under packages/memory may carry a speaker name from the denylist. The denylist and the
// allowlist of frozen files are sha256 sidecars in test-fixtures/, so no name is stored in clear text.

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageDir, "../..");

function listFiles(): string[] {
  try {
    return execFileSync("git", ["ls-files", "--", "packages/memory"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n").filter((line) => line.length > 0);
  } catch {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === "dist") continue;
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk(full); else out.push(path.relative(repoRoot, full).split(path.sep).join("/"));
      }
    };
    walk(packageDir);
    return out;
  }
}
const sidecar = (name: string): string => readFileSync(path.join(packageDir, "test-fixtures", name), "utf8");

describe("benchmark speaker names stay out of memory test fixtures", () => {
  const denylist = parseSums(sidecar("benchmark-name-denylist.sums"), "benchmark-name-denylist.sums", /^(?:hard|soft)-\d{3}$/u);
  const allowlistByDigest = parseSums(sidecar("benchmark-name-allowlist.sums"), "benchmark-name-allowlist.sums", /^packages\/memory\/\S+$/u);
  const hard = new Set<string>();
  const soft = new Set<string>();
  for (const [label, digest] of denylist) (label.startsWith("hard-") ? hard : soft).add(digest);
  // The allowlist file is `<sha256 of the file>  <path>`; parseSums keys by the second column (the path).
  const allowlist = allowlistByDigest;

  it("the sidecars parse strictly", () => {
    expect(hard.size).toBe(15);
    expect(soft.size).toBe(3);
    expect(allowlist.size).toBe(19);
    expect(() => parseSums("not a line\n", "x", /./u)).toThrow(/malformed/u);
    expect(() => parseSums(`${"a".repeat(64)}  hard-001\n${"b".repeat(64)}  hard-001\n`, "x", /./u)).toThrow(/duplicates/u);
  });

  it("no scanned file carries a denylisted name outside the allowlist", () => {
    const files = listFiles().filter(inLintScope);
    expect(files.length).toBeGreaterThan(100);
    const failures: string[] = [];
    const warned: string[] = [];
    let allowlisted = 0;
    for (const file of files) {
      const verdict = checkFile(file, readFileSync(path.join(repoRoot, file), "utf8"), hard, soft, allowlist);
      if (verdict.failure !== undefined) failures.push(verdict.failure);
      if (verdict.soft > 0) warned.push(`${file}: ${verdict.soft} soft-listed word occurrence(s)`);
    }
    for (const line of warned) console.warn(line);
    for (const file of allowlist.keys()) if (files.includes(file)) allowlisted += 1;
    console.info(`benchmark-name-lint: scanned ${files.length}, failing ${failures.length}, allowlisted present ${allowlisted}, soft-warn files ${warned.length}`);
    expect(failures).toEqual([]);
  }, 60_000);
});
