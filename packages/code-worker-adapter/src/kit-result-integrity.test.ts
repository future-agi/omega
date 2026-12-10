import { describe, expect, it } from "vitest";
import {
  createOmegaCodeWorkerAdapterKitResult,
  createOmegaCodeWorkerAdapterManifest,
  omegaCodeWorkerAdapterKitResultToJson,
  parseOmegaCodeWorkerAdapterKitResult
} from "./index.js";

function kitJson(complete: boolean): Record<string, unknown> {
  const manifest = createOmegaCodeWorkerAdapterManifest({
    adapterId: "code-worker:integrity",
    createdAt: "2026-06-01T13:01:00.000Z",
    name: "Integrity Code Worker",
    command: "worker-cli"
  });
  const result = createOmegaCodeWorkerAdapterKitResult({
    generatedAt: "2026-06-01T13:02:00.000Z",
    manifest,
    evidence: {
      adapterRecordId: "adapter-record-integrity",
      delegatedWorkRecordIds: ["delegated-work-record-integrity"],
      workerPoolRecordId: "worker-pool-record-integrity",
      workerPoolStatus: "ready",
      ...(complete
        ? { workerPoolEvalRecordId: "worker-pool-eval-record-integrity", workerPoolEvalStatus: "passed" as const }
        : {})
    },
    metadata: { source: "unit-test" }
  });
  // What `--out` writes and a reader later loads: plain JSON.
  return JSON.parse(JSON.stringify(omegaCodeWorkerAdapterKitResultToJson(result))) as Record<string, unknown>;
}

describe("reading a kit result back checks its fingerprint", () => {
  it("parses an untouched kit result, passed or failed", () => {
    for (const complete of [true, false]) {
      const json = kitJson(complete);
      const parsed = parseOmegaCodeWorkerAdapterKitResult(json);
      expect(parsed.fingerprint).toBe(json.fingerprint);
      expect(parsed.ready).toBe(complete);
    }
  });

  it("refuses a failed kit edited to say ready", () => {
    const json = kitJson(false);
    expect(() => parseOmegaCodeWorkerAdapterKitResult({ ...json, ready: true })).toThrow(/fingerprint|ready/);
    expect(() => parseOmegaCodeWorkerAdapterKitResult({ ...json, ready: true, status: "passed" })).toThrow(
      /fingerprint|status/
    );
  });

  it("refuses edited gates or evidence", () => {
    const json = kitJson(false);
    const gates = (json.gates as { status: string }[]).map((gate) => ({ ...gate, status: "passed" }));
    expect(() => parseOmegaCodeWorkerAdapterKitResult({ ...json, gates })).toThrow(/fingerprint|status/);
    const evidence = { ...(json.evidence as Record<string, unknown>), workerPoolEvalRecordId: "forged" };
    expect(() => parseOmegaCodeWorkerAdapterKitResult({ ...json, evidence })).toThrow(/fingerprint/);
  });
});
