import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  initializeQualityBaselineAuthority,
  QualityBaselineSignatureError,
  signQualityBaselineManifest,
  verifyQualityBaselineManifest,
} from "./quality-baseline-signature.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(here, "quality-baseline-signature.mjs");

function baselinePayload() {
  return {
    releaseReadiness: {
      reasons: [],
      ready: true,
    },
    population: {
      categories: {
        terminal: { taskPassed: 8, attempts: 8 },
        browser: { taskPassed: 9, attempts: 9 },
        research: { taskPassed: 8, attempts: 8 },
        "tool-use": { taskPassed: 8, attempts: 8 },
        coding: { taskPassed: 9, attempts: 9 },
        "tool-call": { taskPassed: 8, attempts: 8 },
      },
      providerErrors: 0,
      taskPassed: 50,
      uiPassed: 50,
      uniqueTasks: 50,
      attempts: 50,
    },
    resultSetSha256: "a".repeat(64),
    schemaVersion: "omega-tui-quality-baseline-inputs/v2",
  };
}

function fixtureRoot(prefix) {
  return mkdtempSync(resolve(tmpdir(), prefix));
}

function writePayload(root) {
  const path = resolve(root, "quality-inputs.json");
  writeFileSync(path, `${JSON.stringify(baselinePayload(), null, 2)}\n`);
  return path;
}

function assertSignatureError(code) {
  return (cause) => (
    cause instanceof QualityBaselineSignatureError
    && cause.code === code
  );
}

test("CLI creates a 0600 authority, signs, and verifies without the private key", () => {
  const root = fixtureRoot("omega-quality-signature-valid-");
  try {
    const authorityDir = resolve(root, "authority");
    const payloadPath = writePayload(root);
    const manifestPath = resolve(root, "signed-manifest.json");

    const initialized = spawnSync(
      process.execPath,
      [cliPath, "init", "--authority-dir", authorityDir],
      { encoding: "utf8" },
    );
    assert.equal(initialized.status, 0, initialized.stderr || initialized.stdout);
    assert.equal(statSync(resolve(authorityDir, "private-key.pem")).mode & 0o777, 0o600);

    const signed = spawnSync(
      process.execPath,
      [
        cliPath,
        "sign",
        "--authority-dir",
        authorityDir,
        "--payload",
        payloadPath,
        "--out",
        manifestPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(signed.status, 0, signed.stderr || signed.stdout);
    const signedResult = JSON.parse(signed.stdout);
    assert.match(signedResult.payloadSha256, /^[a-f0-9]{64}$/u);

    rmSync(resolve(authorityDir, "private-key.pem"));
    const verified = spawnSync(
      process.execPath,
      [
        cliPath,
        "verify",
        "--manifest",
        manifestPath,
        "--authority",
        resolve(authorityDir, "authority.public.json"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(verified.status, 0, verified.stderr || verified.stdout);
    assert.deepEqual(JSON.parse(verified.stdout), {
      operation: "verify",
      valid: true,
      keyId: signedResult.keyId,
      payloadSha256: signedResult.payloadSha256,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verification rejects a tampered baseline payload", async () => {
  const root = fixtureRoot("omega-quality-signature-tamper-");
  try {
    const authorityDir = resolve(root, "authority");
    const payloadPath = writePayload(root);
    const manifestPath = resolve(root, "signed-manifest.json");
    const tamperedPath = resolve(root, "tampered-manifest.json");
    const authority = await initializeQualityBaselineAuthority(authorityDir);
    await signQualityBaselineManifest({
      authorityDir,
      payloadPath,
      outputPath: manifestPath,
    });

    const tampered = JSON.parse(readFileSync(manifestPath, "utf8"));
    tampered.payload.population.taskPassed -= 1;
    writeFileSync(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`);
    await assert.rejects(
      verifyQualityBaselineManifest({
        manifestPath: tamperedPath,
        authorityPath: authority.publicAuthorityPath,
      }),
      assertSignatureError("payload_digest_mismatch"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verification rejects a manifest signed by the wrong authority", async () => {
  const root = fixtureRoot("omega-quality-signature-authority-");
  try {
    const firstDir = resolve(root, "first-authority");
    const secondDir = resolve(root, "second-authority");
    const payloadPath = writePayload(root);
    const manifestPath = resolve(root, "signed-manifest.json");
    await initializeQualityBaselineAuthority(firstDir);
    const second = await initializeQualityBaselineAuthority(secondDir);
    await signQualityBaselineManifest({
      authorityDir: firstDir,
      payloadPath,
      outputPath: manifestPath,
    });

    await assert.rejects(
      verifyQualityBaselineManifest({
        manifestPath,
        authorityPath: second.publicAuthorityPath,
      }),
      assertSignatureError("authority_mismatch"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("authority initialization and manifest signing refuse overwrites", async () => {
  const root = fixtureRoot("omega-quality-signature-overwrite-");
  try {
    const authorityDir = resolve(root, "authority");
    const payloadPath = writePayload(root);
    const manifestPath = resolve(root, "signed-manifest.json");
    await initializeQualityBaselineAuthority(authorityDir);
    await assert.rejects(
      initializeQualityBaselineAuthority(authorityDir),
      assertSignatureError("authority_exists"),
    );
    const original = await signQualityBaselineManifest({
      authorityDir,
      payloadPath,
      outputPath: manifestPath,
    });
    await assert.rejects(
      signQualityBaselineManifest({
        authorityDir,
        payloadPath,
        outputPath: manifestPath,
      }),
      assertSignatureError("output_exists"),
    );
    assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
