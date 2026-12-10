import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureSWEbenchCandidateArtifact,
  cleanupSWEbenchDisposables,
  reconstructLegacySWEbenchCandidateArtifact,
} from "./swebench-environment.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let corpusById;

function corpusTask(id) {
  if (corpusById === undefined) {
    const corpus = JSON.parse(readFileSync(resolve(here, "..", "corpus-10k.json"), "utf8"));
    corpusById = new Map(corpus.map((task) => [task.id, task]));
  }
  return corpusById.get(id);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isWithin(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path === "" || (!path.startsWith("..") && !path.startsWith("/"));
}

function assertTrustedRunPaths(resultPath, result) {
  const runDirectory = dirname(resultPath);
  const workspaceDirectory = resolve(runDirectory, "..", "..", "workspaces");
  const environment = result?.environment;
  if (!isWithin(workspaceDirectory, environment?.paths?.workspace ?? "")) {
    throw new Error(`workspace is outside the simulation workspace directory: ${environment?.paths?.workspace}`);
  }
  if (!isWithin(resolve(runDirectory, ".private"), environment?.paths?.fixtureDirectory ?? "")) {
    throw new Error(`private fixture is outside the run directory: ${environment?.paths?.fixtureDirectory}`);
  }
}

export function backfillSWEbenchRunRetention(resultFile) {
  const resultPath = resolve(resultFile);
  const source = readFileSync(resultPath);
  const output = JSON.parse(source.toString("utf8"));
  if (output.status !== "completed") {
    throw new Error(`refusing to prune an incomplete run: ${resultPath}`);
  }
  const receipts = [];
  for (const result of output.results ?? []) {
    if (!/^swe-bench/i.test(String(result?.family ?? "")) || result?.environment === undefined) continue;
    assertTrustedRunPaths(resultPath, result);
    let candidateArtifact;
    if (result.verdict?.out === undefined) {
      candidateArtifact = {
        kind: "swebench-candidate-artifact/v1",
        produced: false,
        reason: "model-not-run",
      };
    } else {
      const artifactPath = `${resolve(result.verdict.out)}.candidate.patch`;
      const receiptPath = `${artifactPath}.json`;
      if (existsSync(artifactPath) && existsSync(receiptPath)) {
        candidateArtifact = JSON.parse(readFileSync(receiptPath, "utf8"));
        const actual = readFileSync(artifactPath);
        if (candidateArtifact.sha256 !== sha256(actual) || candidateArtifact.bytes !== actual.length) {
          throw new Error(`candidate artifact receipt mismatch: ${artifactPath}`);
        }
      } else {
        const template = result.environment.setup?.evaluationTemplate;
        if (template?.kind === "swebench-evaluation-template/v1" && existsSync(result.environment.paths?.evaluationTemplatePath)) {
          candidateArtifact = captureSWEbenchCandidateArtifact(result.environment, artifactPath);
        } else {
          const hiddenPatchApplied = result.oracle?.hiddenPatchApplied === true;
          const task = hiddenPatchApplied ? corpusTask(result.id) : undefined;
          const hiddenTestPatch = hiddenPatchApplied
            ? (task?.swebench?.testPatch ?? task?.swebench?.test_patch)
            : "";
          if (hiddenPatchApplied && (typeof hiddenTestPatch !== "string" || hiddenTestPatch.length === 0)) {
            throw new Error(`legacy candidate reconstruction is missing the official hidden patch: ${result.id}`);
          }
          candidateArtifact = reconstructLegacySWEbenchCandidateArtifact(
            result.environment,
            hiddenTestPatch,
            artifactPath,
          );
        }
      }
    }
    const retention = cleanupSWEbenchDisposables(result.environment);
    if (retention?.ok !== true) {
      throw new Error(`SWE-bench cleanup failed: ${retention?.error ?? "one or more targets remained"}`);
    }
    receipts.push({ id: result.id, candidateArtifact, retention });
  }
  const receipt = {
    kind: "swebench-retention-backfill/v1",
    resultPath,
    resultSha256: sha256(source),
    completedAt: new Date().toISOString(),
    receipts,
  };
  const path = resolve(dirname(resultPath), "retention-backfill.json");
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
  return { path, ...receipt };
}

const invoked = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invoked === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("usage: node backfill-swebench-retention.mjs <result.json> [...result.json]");
    process.exit(2);
  }
  const results = files.map(backfillSWEbenchRunRetention);
  console.log(JSON.stringify({ ok: true, results }, null, 2));
}
