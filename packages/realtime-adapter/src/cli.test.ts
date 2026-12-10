import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmegaRealtimeProviderAdapter,
  OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL
} from "./index.js";
import {
  realtimeProviderKitCli,
  runRealtimeProviderKitExport
} from "./cli.js";

describe("omega-realtime-provider-kit cli", () => {
  it("runs exported kit options through the reusable provider conformance kit", async () => {
    const provider = createOmegaRealtimeProviderAdapter({
      id: "cli-fixture-provider",
      provider: "cli-fixture",
      metadata: {
        concreteProviderPackage: "@omega/realtime-cli-fixture",
        adapterFamily: "cli-fixture"
      }
    });

    const result = await runRealtimeProviderKitExport(() => ({
      provider,
      stats: false,
      interrupt: false,
      requiredStatsPollers: 0,
      requiredInterruptSinks: 0
    }), {
      args: [],
      cwd: process.cwd(),
      env: {}
    });

    expect(result.protocol).toBe(OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL);
    expect(result.adapterId).toBe("cli-fixture-provider");
    // The fixture declares the default capabilities and protocols and passes no probe for them.
    expect(result.status).toBe("unverified");
    expect(result.ready).toBe(false);
    expect(result.releaseEvidence.kind).toBe("realtime_provider_conformance");
    expect(result.releaseEvidence.metadata).toMatchObject({
      package: "@omega/realtime-cli-fixture",
      adapterFamily: "cli-fixture"
    });
  });

  it("names the unverified gates and exits 1 for a run with a declared capability and no probe", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-realtime-kit-"));
    const moduleSource = `export default {
  protocol: "${OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL}",
  adapterId: "phone", providerId: "phone", checkedAt: "2026-10-23T00:00:00.000Z", status: "unverified", ready: false,
  report: { id: "r", status: "unverified", gates: [{ id: "capability_probe:recording", status: "unverified" }, { id: "protocol_probe:sip", status: "unverified" }] },
  releaseEvidence: { id: "e", kind: "realtime_provider_conformance", status: "unverified", passed: false },
  proofReceipt: { protocol: "omega-evidence-proof/v0", subject: { kind: "realtime_provider_conformance", id: "phone" } },
  summary: { ready: false }
};\n`;
    let stdout = "";
    const code = await realtimeProviderKitCli(["run", `data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`], {
      cwd: dir,
      env: {},
      stdout: { write(chunk: string) { stdout += chunk; } }
    });
    expect(code).toBe(1);
    expect(stdout).toContain("Realtime provider kit: unverified\n");
    expect(stdout).toContain("Not verified: capability_probe:recording, protocol_probe:sip\n");
  });

  it("loads a kit result module and writes release artifacts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-realtime-kit-"));
    const moduleSource = `export default {
  protocol: "${OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL}",
  adapterId: "external-audio-room",
  providerId: "external-room",
  checkedAt: "2026-05-31T00:00:00.000Z",
  status: "passed",
  ready: true,
  report: { id: "report_1", status: "passed" },
  releaseEvidence: { id: "evidence_1", kind: "realtime_provider_conformance", status: "passed", passed: true },
  proofReceipt: { id: "proof_1", protocol: "omega-evidence-proof/v0", subject: { kind: "realtime_provider_conformance", id: "external-audio-room" } },
  summary: { ready: true }
};\n`;
    const modulePath = `data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`;
    let stdout = "";
    const code = await realtimeProviderKitCli([
      "run",
      modulePath,
      "--out",
      "kit.json",
      "--report-out",
      "report.json",
      "--release-evidence-out",
      "release.json",
      "--proof-out",
      "proof.json",
      "--summary-out",
      "summary.json",
      "--json"
    ], {
      cwd: dir,
      env: {},
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        }
      }
    });

    expect(code).toBe(0);
    const payload = JSON.parse(stdout) as {
      readonly action: string;
      readonly files: Record<string, string>;
      readonly status: string;
      readonly ready: boolean;
    };
    expect(payload).toMatchObject({
      action: "realtime-provider-kit.run",
      status: "passed",
      ready: true,
      files: {
        result: "kit.json",
        report: "report.json",
        releaseEvidence: "release.json",
        proofReceipt: "proof.json",
        summary: "summary.json"
      }
    });
    expect(JSON.parse(await readFile(path.join(dir, "kit.json"), "utf8"))).toMatchObject({
      protocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      adapterId: "external-audio-room"
    });
    expect(JSON.parse(await readFile(path.join(dir, "release.json"), "utf8"))).toMatchObject({
      kind: "realtime_provider_conformance",
      passed: true
    });
  });
});
