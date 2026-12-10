import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NODE_FLOOR } from "./doctor/checks.js";

const checkNode = fileURLToPath(new URL("../bin/check-node.mjs", import.meta.url));
const matrix = fileURLToPath(new URL("../../../release/support-matrix.json", import.meta.url));

/** Runs check-node.mjs as a child that reports `version` as its Node version. */
function runCheck(version: string) {
  const preload = `data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"${version}"}})`;
  return spawnSync(process.execPath, ["--import", preload, checkNode], { encoding: "utf8" });
}

describe("CLI Node floor", () => {
  it("equals the support matrix floor", () => {
    const floor = (JSON.parse(readFileSync(matrix, "utf8")) as { node: { floor: string } }).node.floor;
    expect(NODE_FLOOR).toBe(floor);
  });

  it.each(["22.17.0", "22.17.9", "22.13.0", "20.19.0"])("check-node refuses %s", (version) => {
    const run = runCheck(version);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`Omega requires Node.js 22.18.0 or later (found ${version}).`);
  });

  it.each(["22.18.0", "22.20.1", "23.0.0", "24.1.0"])("check-node accepts %s", (version) => {
    expect(runCheck(version).status).toBe(0);
  });
});
