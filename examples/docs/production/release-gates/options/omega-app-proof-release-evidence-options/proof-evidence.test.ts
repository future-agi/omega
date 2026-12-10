// What id, uri and metadata do to the release evidence, and `omega release create` reading the file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOmegaAppProofReleaseEvidence } from "@omega/core";
import { main } from "./proof-evidence.ts";

test("defaults, then an explicit id, uri and metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-proof-"));
  try {
    const { proof, derived, named } = await main(join(dir, "proof.json"));
    assert.equal(proof.passed, true);
    assert.deepEqual([proof.summary.evalSuites, proof.summary.simulations], [1, 1]);

    // No options: the id hashes the proof document, and the uri is omega://app-proofs/<id>.json.
    assert.match(derived.proof.id, /^proof_[0-9a-f]{16}$/);
    assert.equal(createOmegaAppProofReleaseEvidence(proof).proof.id, derived.proof.id, "the same proof gives the same id");
    assert.equal(derived.artifact.uri, `omega://app-proofs/${derived.proof.id}.json`);
    assert.equal(derived.artifact.kind, "custom");
    assert.deepEqual(derived.proof.metadata, { release: "2.1.0" }, "the proof plan's metadata is kept");

    // Explicit id and uri; metadata is merged over the plan's, and copied onto the artifact.
    assert.equal(named.proof.id, "proof-2-1-0");
    assert.equal(named.artifact.id, "app_proof_proof-2-1-0");
    assert.equal(named.artifact.uri, "https://ci.example.com/proofs/2.1.0.json");
    assert.deepEqual(named.proof.metadata, { release: "2.1.0", commit: "4f2c9e1" });
    assert.equal(named.artifact.metadata?.commit, "4f2c9e1");
    assert.equal((named.artifact.metadata?.omega as { framework: { passed: boolean } }).framework.passed, true);
    assert.equal(named.evalResults.length, 1);
    assert.equal(named.simulationResults.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omega release create reads the evidence file into its eval and simulation gates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-proof-cli-"));
  const home = mkdtempSync(join(tmpdir(), "omega-docs-proof-home-"));
  try {
    await main(join(dir, "proof.json"));
    const spec = { id: "ticket-summarizer", name: "Ticket summarizer", instructions: "Summarize the ticket.", model: "echo" };
    writeFileSync(join(dir, "omega.agent.json"), JSON.stringify(spec));
    const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
    const run = spawnSync(process.execPath, [join(process.cwd(), "packages/cli/dist/index.js"), "release", "create",
      "--spec", "omega.agent.json", "--app-proof-evidence", "proof.json", "--json"], { cwd: dir, env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const { release } = JSON.parse(run.stdout) as { release: { gates: { id: string; status: string }[]; artifacts: { uri: string }[] } };
    const gate = (id: string) => release.gates.find((g) => g.id === id)?.status;
    assert.deepEqual([gate("eval"), gate("simulation")], ["passed", "passed"]);
    assert.ok(release.artifacts.some((artifact) => artifact.uri === "https://ci.example.com/proofs/2.1.0.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
