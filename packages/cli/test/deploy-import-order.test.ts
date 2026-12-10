import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("imports deploy-run-history first in a fresh Node process", () => {
  const entry = new URL("../dist/deploy-run-history.js", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(process.argv[1])", entry.href], {
    encoding: "utf8", timeout: 30_000
  });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
});

// Each source entry gets a fresh module cache and tsx's actual ESM transform.
it.each(["deploy-local-events", "deploy-audit-events", "deploy-run-history", "deploy-scale", "deploy-platform", "deploy-command"])(
  "%s loads as the first deploy module under tsx",
  (name) => {
    const entry = new URL(`../src/${name}.ts`, import.meta.url);
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "await import(process.argv[1])", entry.href], {
      cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 30_000
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
  },
  35_000
);
