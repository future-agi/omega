#!/usr/bin/env node
// source-contract-child - runs ONE base-owned source contract's PROBE against a candidate's module, in a process of its own,
// so the source-contract gate (source-contract-registry.mjs --check-repo) loads no candidate code itself (ruling 57 (5), with
// ruling 55). The gate starts this file from its own checkout, never from the candidate's.
//
// WHAT IT DOES. It imports the candidate and reports; it judges nothing. The request names the exports to
// read and the calls to make (plain JSON arguments); the child reports each export's type and primitive value and each
// call's result as JSON text, or what the call threw (source-contract-registry.mjs probeSourceContractInThisProcess). Every
// contract clause runs in the gate process, on those plain values, with the gate's own built-ins.
// ORDER. runner-intrinsics.mjs is the first import, so the intrinsic prototypes are frozen before anything else here is
// evaluated. The gate starts this process with OMEGA_ALLOW_INTRINSIC_MUTATION cleared, and this file freezes again
// (hardenIntrinsics is idempotent) and checks the freeze, so the opt-out never applies here. Then it captures the
// functions it reports with and reads its request (nonce, candidate repo, file, contract index, probe) from stdin, all
// before the candidate is imported.
// CHANNEL. The result is ONE JSON line on file descriptor 3, written with the captured JSON.stringify and fs.writeSync, and
// it carries the nonce, which only the gate and this module's own scope hold (not argv, not the environment). The gate
// reads nothing else: not stdout, stderr or the exit code alone. A candidate that replaces console.log, JSON.stringify or
// process.stdout.write cannot change that line, and a line it writes itself has no nonce; a second line, a line without the
// nonce, a crash, a non-zero exit or a timeout fails the check.
// WHAT STAYS IN HERE. Inside this process the candidate shares the realm with the probe: the prototypes are frozen, but
// constructors, static methods and globals are not (P-POLL-2). The probe uses only functions captured before the candidate
// loads, and no clause runs here, so a replaced Array.isArray or Object.keys changes no verdict; the values reported are
// the JSON form of the candidate's own outputs (JSON.stringify of each result, so a result's own toJSON decides that
// form), which is what the gate judges.

import { hardenIntrinsics } from "../runtime/omega-org/runner-intrinsics.mjs";
import { readFileSync, writeSync } from "node:fs";

export const SOURCE_CONTRACT_CHILD_PROTOCOL = "omega-source-contract-child/v2";
const RESULT_FD = 3;
const STRINGIFY = JSON.stringify;
const PARSE = JSON.parse;
const WRITE = writeSync;
const EXIT = process.exit.bind(process);
const IS_FROZEN = Object.isFrozen;

const request = PARSE(readFileSync(0, "utf8"));
hardenIntrinsics();
const frozen = [Object.prototype, Function.prototype, Array.prototype, String.prototype, RegExp.prototype].every((p) => IS_FROZEN(p));

let report;
if (!frozen) {
  report = { childError: "the contract child could not freeze the intrinsic prototypes" };
} else {
  const registry = await import("./source-contract-registry.mjs");
  report = await registry.probeSourceContractInThisProcess({ repoDir: request.repoDir, file: request.file, exports: request.exports, calls: request.calls });
}
WRITE(RESULT_FD, STRINGIFY({ protocol: SOURCE_CONTRACT_CHILD_PROTOCOL, nonce: request.nonce, file: request.file, index: request.index, ...report }) + "\n");
EXIT(0);
