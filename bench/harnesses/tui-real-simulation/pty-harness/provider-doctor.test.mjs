import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = resolve(fileURLToPath(new URL(".", import.meta.url)));
const doctor = resolve(here, "provider-doctor.mjs");

function fakeOmega(path, payload, stderr = "") {
  writeFileSync(path, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(payload))});\nprocess.stderr.write(${JSON.stringify(stderr)});\n`);
  chmodSync(path, 0o755);
}

test("reports stored OpenAI OAuth as credential-ready without treating it as a usable model preflight", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-provider-doctor-"));
  const omegaBin = resolve(root, "omega-status");
  const secret = "oauth-token-must-not-appear-in-provider-doctor";
  try {
    fakeOmega(omegaBin, {
      setupOnboarding: {
        credentials: {
          readyBackends: [{ backend: "openai", label: "openai (oauth, stored)", source: "stored" }],
          valuesPrinted: false,
        },
      },
    }, secret);
    const run = spawnSync(process.execPath, [doctor, "--json", "--runs-dir", resolve(root, "runs"), "--corpus", resolve(root, "corpus.json")], {
      cwd: here,
      env: { ...process.env, OMEGA_BIN: omegaBin },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    const codex = report.backends.find((backend) => backend.backend === "codex");
    const openai = report.backends.find((backend) => backend.backend === "openai");

    assert.equal(report.overall, "blocked");
    for (const backend of [codex, openai]) {
      assert.equal(backend.latestStatus, "credential-ready");
      assert.equal(backend.category, "credential-ready-no-model-proof");
      assert.deepEqual(backend.localSignals.openAiOauth, {
        verified: true,
        status: "ready",
        vendor: "openai",
        mode: "oauth",
        source: "stored",
        valuesPrinted: false,
        check: "omega-connect-status-v1",
      });
    }
    assert.doesNotMatch(run.stdout, new RegExp(secret, "u"));
    assert.doesNotMatch(run.stderr, new RegExp(secret, "u"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
