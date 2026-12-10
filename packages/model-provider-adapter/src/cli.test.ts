import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmegaModelProviderAdapter,
  OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL
} from "./index.js";
import {
  modelProviderKitCli,
  runModelProviderKitExport
} from "./cli.js";

describe("omega-model-provider-kit cli", () => {
  it("runs exported kit options through the reusable provider conformance kit", async () => {
    const provider = createOmegaModelProviderAdapter({
      id: "cli-model-provider",
      supports: ["text"],
      providerKind: "chat-completions-compatible",
      providerModel: "frontier-cli",
      credentialRef: "OMEGA_MODEL_API_KEY",
      packageId: "@omega/model-provider-cli-fixture",
      adapterFamily: "chat-compatible",
      async generate({ request }) {
        const user = request.messages.find((message) => message.role === "user");
        return { content: String(user?.content ?? "").replace("Reply with exactly: ", "") };
      }
    });

    const result = await runModelProviderKitExport(() => ({
      provider,
      live: true,
      requireLive: true,
      requiredModalities: ["text"],
      redactionSecrets: ["cli-secret"]
    }), {
      args: [],
      cwd: process.cwd(),
      env: {}
    });

    expect(result.protocol).toBe(OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL);
    expect(result.providerId).toBe("cli-model-provider");
    expect(result.status).toBe("passed");
    expect(result.releaseEvidence.kind).toBe("model_provider_smoke");
    expect(result.releaseEvidence.metadata).toMatchObject({
      package: "@omega/model-provider-cli-fixture",
      adapterFamily: "chat-compatible",
      credentialRef: "OMEGA_MODEL_API_KEY",
      gates: 5,
      failedGates: 0
    });
    expect(JSON.stringify(result)).not.toContain("cli-secret");
  });

  it("loads a kit result module and writes release artifacts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-model-provider-kit-"));
    const moduleSource = `export default {
  protocol: "${OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL}",
  providerId: "external-model-provider",
  checkedAt: "2026-05-31T00:00:00.000Z",
  status: "passed",
  ready: true,
  report: { id: "report_1", status: "passed" },
  releaseEvidence: { id: "evidence_1", kind: "model_provider_smoke", status: "passed", passed: true },
  proofReceipt: { id: "proof_1", protocol: "omega-evidence-proof/v0", subject: { kind: "model_provider_smoke", id: "external-model-provider.smoke" } },
  summary: { ready: true }
};\n`;
    const modulePath = `data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`;
    let stdout = "";
    const code = await modelProviderKitCli([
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
      action: "model-provider-kit.run",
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
      protocol: OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      providerId: "external-model-provider"
    });
    expect(JSON.parse(await readFile(path.join(dir, "release.json"), "utf8"))).toMatchObject({
      kind: "model_provider_smoke",
      passed: true
    });
    // Known issue #80: the files omega release create reads (--model-provider-smoke, --model-provider-proof) record a
    // sha256 digest, so an edit after writing reads as a mismatch.
    for (const name of ["kit.json", "release.json", "proof.json"]) {
      const written = JSON.parse(await readFile(path.join(dir, name), "utf8")) as Record<string, unknown>;
      expect(verifyOmegaEvidenceIntegrity(written).state, name).toBe("verified");
      expect(verifyOmegaEvidenceIntegrity({ ...written, id: "edited-after-writing" }).state, name).toBe("mismatch");
    }
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { verifyOmegaEvidenceIntegrity } from "@omega/core";
