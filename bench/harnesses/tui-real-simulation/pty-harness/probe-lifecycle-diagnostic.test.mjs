import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PROBE_LIFECYCLE_DIAGNOSTIC_KIND,
  probeLifecycleDiagnosticPath,
  readProbeLifecycleDiagnostic,
  settleCaptureAndReadProbeLifecycleDiagnostic,
} from "./probe-lifecycle-diagnostic.mjs";

test("derives a launch-private diagnostic path", async () => {
  const first = mkdtempSync(join(tmpdir(), "omega-probe-private-first-"));
  const second = mkdtempSync(join(tmpdir(), "omega-probe-private-second-"));
  try {
    const firstPath = probeLifecycleDiagnosticPath(first);
    const secondPath = probeLifecycleDiagnosticPath(second);

    assert.equal(firstPath, join(first, "lifecycle-diagnostic.json"));
    assert.notEqual(firstPath, secondPath);
    assert.throws(
      () => probeLifecycleDiagnosticPath("relative"),
      /must be absolute/,
    );
  } finally {
    await Promise.all([
      rm(first, { recursive: true, force: true }),
      rm(second, { recursive: true, force: true }),
    ]);
  }
});

test("accepts only the expected immutable lifecycle diagnostic shape", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-probe-diagnostic-"));
  try {
    const diagnostic = probeLifecycleDiagnosticPath(root);
    const value = {
      kind: PROBE_LIFECYCLE_DIAGNOSTIC_KIND,
      stage: "turn.error",
      detail: "Error: redacted cause",
    };
    writeFileSync(diagnostic, `${JSON.stringify(value)}\n`, {
      mode: 0o600,
      flag: "wx",
    });

    assert.deepEqual(readProbeLifecycleDiagnostic(diagnostic), value);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects malformed, unrelated, and symlinked diagnostics", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-probe-diagnostic-invalid-"));
  try {
    const wrongKind = join(root, "wrong-kind.json");
    const wrongStage = join(root, "wrong-stage.json");
    const target = join(root, "target.json");
    const link = join(root, "link.json");
    writeFileSync(wrongKind, JSON.stringify({
      kind: "other",
      stage: "turn.error",
      detail: "redacted",
    }));
    writeFileSync(wrongStage, JSON.stringify({
      kind: PROBE_LIFECYCLE_DIAGNOSTIC_KIND,
      stage: "runtime.run.start",
      detail: "redacted",
    }));
    writeFileSync(target, JSON.stringify({
      kind: PROBE_LIFECYCLE_DIAGNOSTIC_KIND,
      stage: "startup.error",
      detail: "redacted",
    }));
    symlinkSync(target, link);

    assert.equal(readProbeLifecycleDiagnostic(wrongKind), undefined);
    assert.equal(readProbeLifecycleDiagnostic(wrongStage), undefined);
    assert.equal(readProbeLifecycleDiagnostic(link), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("settles before final capture and then reads the lifecycle diagnostic", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-probe-diagnostic-settle-"));
  try {
    const diagnostic = probeLifecycleDiagnosticPath(root);
    const capture = join(root, "probe.raw");
    const value = {
      kind: PROBE_LIFECYCLE_DIAGNOSTIC_KIND,
      stage: "startup.error",
      detail: "Error: shutdown surfaced the startup failure",
    };
    writeFileSync(capture, "stale\n");

    const observed = await settleCaptureAndReadProbeLifecycleDiagnostic(
      diagnostic,
      async () => {
        writeFileSync(diagnostic, `${JSON.stringify(value)}\n`, {
          mode: 0o600,
          flag: "wx",
        });
        return { exited: true, exitCode: 0, signal: null };
      },
      async () => writeFileSync(capture, "current\n"),
    );

    assert.deepEqual(observed, {
      settlement: { exited: true, exitCode: 0, signal: null },
      lifecycleDiagnostic: value,
    });
    assert.equal(readFileSync(capture, "utf8"), "current\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
