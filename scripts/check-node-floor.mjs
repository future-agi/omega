#!/usr/bin/env node
// check-node-floor - CI's Node floor. ci.yml asks setup-node for the range "22 >=22.15.0" (the docs'
// node-tested claim reads its major); this checks the Node that actually runs against that range (same major, at or above
// the floor) and writes the exact version into the run's receipt, the job summary ($GITHUB_STEP_SUMMARY), so every run
// says which Node it tested. CI runs it right before pnpm check:rsi-firewall, whose grading-isolation test needs
// module.registerHooks and --frozen-intrinsics (Node 22.15+).
// usage: node scripts/check-node-floor.mjs <floor x.y.z> [--receipt <file>]   (default receipt: $GITHUB_STEP_SUMMARY, if set)

import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const triple = (version) => String(version).replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10));

/** Is `version` in the range "<floor major> >=<floor>"? */
export function meetsNodeFloor(version, floor) {
  const [major, minor, patch] = triple(version);
  const [floorMajor, floorMinor, floorPatch] = triple(floor);
  if (major !== floorMajor) return false;
  return minor > floorMinor || (minor === floorMinor && patch >= floorPatch);
}

export function checkNodeFloor({ floor, version = process.versions.node, receipt = process.env.GITHUB_STEP_SUMMARY || "" } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(String(floor || ""))) return { ok: false, line: "check-node-floor: give the floor as x.y.z (got " + JSON.stringify(floor) + ")" };
  const ok = meetsNodeFloor(version, floor);
  const line = "Node v" + version + (ok ? " meets" : " is outside") + " the CI range \"" + triple(floor)[0] + " >=" + floor + "\"";
  if (receipt) appendFileSync(receipt, "- " + line + " (exact version this run tested)\n");
  return { ok, line };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--receipt");
  const result = checkNodeFloor({ floor: args[0], ...(at >= 0 ? { receipt: args[at + 1] || "" } : {}) });
  (result.ok ? console.log : console.error)(result.line);
  process.exitCode = result.ok ? 0 : 1;
}
