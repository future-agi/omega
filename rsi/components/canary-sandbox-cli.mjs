#!/usr/bin/env node
// Runs one sandboxed candidate lane for a synchronous caller (canary-sandbox.mjs runCandidateLaneSync): the request is JSON on stdin,
// the result is one JSON line on stdout. The protected trees are derived here from the repo and the lane's own data variables.
import { readFileSync } from "node:fs";
import { deriveProtectedTrees } from "./behaviour-sandbox.mjs";
import { runCandidateLane } from "./canary-sandbox.mjs";

const request = JSON.parse(readFileSync(0, "utf8"));
const trees = deriveProtectedTrees({ repoRoot: request.repoRoot, env: request.laneEnv });
const result = await runCandidateLane({ ...request, trees });
const { files: _files, ...rest } = result;
process.stdout.write(JSON.stringify({ ...rest, stdout: String(result.stdout).slice(-8000), stderr: String(result.stderr).slice(-4000) }) + "\n");
