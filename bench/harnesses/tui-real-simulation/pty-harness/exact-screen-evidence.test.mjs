import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { collectExactScreenEvidence, EXACT_SCREEN_EVIDENCE_KIND } from "./exact-screen-evidence.mjs";
import { createPtyCaptureWriter } from "./pty-capture-writer.mjs";

function fixture(t, name) {
  const root = mkdtempSync(resolve(tmpdir(), `omega-exact-screen-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, rawPath: resolve(root, "session.raw") };
}

async function capture(t, name, value) {
  const output = fixture(t, name);
  const writer = createPtyCaptureWriter(output.rawPath, {
    segmentRawBytes: 32,
    compatibilityRawBytes: 0,
  });
  writer.append(value);
  await writer.finalize();
  return output;
}

test("collects bounded exact-screen evidence while retaining the full viewport artifact", async (t) => {
  const { root, rawPath } = await capture(
    t,
    "healthy",
    "\u001b[2J\u001b[Hvisible Ω界😀\r\nsecond line",
  );
  const artifactPath = `${rawPath}.xterm.json`;

  const evidence = collectExactScreenEvidence(rawPath, {
    outPath: artifactPath,
    relativeTo: root,
    columns: 30,
    rows: 6,
  });

  assert.equal(evidence.kind, EXACT_SCREEN_EVIDENCE_KIND);
  assert.equal(evidence.artifact, "session.raw.xterm.json");
  assert.equal(evidence.ok, true);
  assert.equal(evidence.activeBuffer, "normal");
  assert.equal(evidence.health.normalBufferRestored, true);
  assert.equal(evidence.capture.exact, true);
  assert.match(evidence.capture.rawSha256, /^[a-f0-9]{64}$/u);
  assert.match(evidence.viewportSha256, /^[a-f0-9]{64}$/u);
  assert.match(evidence.content.sha256, /^[a-f0-9]{64}$/u);
  assert.match(evidence.artifactSha256, /^[a-f0-9]{64}$/u);
  assert.equal(existsSync(artifactPath), true);

  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
  assert.match(artifact.viewport.map((row) => row.text).join("\n"), /visible Ω界😀/u);
  assert.equal(Object.hasOwn(evidence, "viewport"), false);
});

test("reports an unrestored alternate buffer without copying screen text into summary errors", async (t) => {
  const { root, rawPath } = await capture(
    t,
    "alternate",
    "normal\u001b[?1049h\u001b[2J\u001b[HPRIVATE_SCREEN_VALUE",
  );

  const evidence = collectExactScreenEvidence(rawPath, {
    relativeTo: root,
    columns: 30,
    rows: 6,
  });

  assert.equal(evidence.ok, false);
  assert.equal(evidence.activeBuffer, "alternate");
  assert.equal(evidence.health.normalBufferRestored, false);
  assert.equal(evidence.runnerStatus, 1);
  assert.match(evidence.error, /unhealthy state/u);
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE_SCREEN_VALUE/u);
});
