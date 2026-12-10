import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmegaWorkflowRuntimeProviderAdapter,
  OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL
} from "./index.js";
import {
  runWorkflowRuntimeProviderKitExport,
  workflowRuntimeProviderKitCli
} from "./cli.js";

describe("omega-workflow-runtime-provider-kit cli", () => {
  it("runs exported kit options through the reusable provider conformance kit", async () => {
    const provider = createOmegaWorkflowRuntimeProviderAdapter({
      id: "cli_fixture_workflow_runtime",
      provider: "workflow-cli-fixture",
      endpoint: "http://127.0.0.1:8790/invoke",
      statusEndpoint: "http://127.0.0.1:8790/status/{invocationId}",
      rollbackRef: "rollback:workflow-runtime-cli-fixture",
      metadata: {
        concreteProviderPackage: "@omega/workflow-runtime-cli-fixture",
        adapterFamily: "workflow-cli-fixture"
      }
    });
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/invoke")) {
        return jsonResponse({
          status: "succeeded",
          output: "cli fixture dispatch ok",
          artifactRefs: ["artifact:workflow-runtime-cli-fixture"],
          traceRefs: ["trace:workflow-runtime-cli-fixture"]
        });
      }
      if (url.includes("/status/")) {
        return jsonResponse({
          status: "succeeded",
          output: "cli fixture poll ok",
          artifactRefs: ["artifact:workflow-runtime-cli-fixture:poll"],
          traceRefs: ["trace:workflow-runtime-cli-fixture:poll"]
        });
      }
      return jsonResponse({ status: "failed", output: `unexpected url ${url}` }, 404);
    };

    const result = await runWorkflowRuntimeProviderKitExport(() => ({
      provider,
      readinessOptions: {
        rollbackRef: "rollback:workflow-runtime-cli-fixture"
      },
      dispatch: { fetch: fetcher },
      poll: { fetch: fetcher }
    }), {
      args: [],
      cwd: process.cwd(),
      env: {}
    });

    expect(result.protocol).toBe(OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL);
    expect(result.adapterId).toBe("cli_fixture_workflow_runtime");
    expect(result.status).toBe("passed");
    expect(result.releaseEvidence.kind).toBe("workflow_runtime_provider_conformance");
    expect(result.releaseEvidence.metadata).toMatchObject({
      package: "@omega/workflow-runtime-cli-fixture",
      adapterFamily: "workflow-cli-fixture",
      invocationRecords: 2,
      invocationStatus: "succeeded",
      pollStatus: "succeeded"
    });
  });

  it("loads a kit result module and writes release artifacts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-workflow-runtime-kit-"));
    const moduleSource = `export default {
  protocol: "${OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL}",
  adapterId: "external-graph-runtime",
  providerId: "external-graph",
  checkedAt: "2026-05-31T00:00:00.000Z",
  status: "passed",
  ready: true,
  report: { id: "report_1", status: "passed" },
  releaseEvidence: { id: "evidence_1", kind: "workflow_runtime_provider_conformance", status: "passed", passed: true },
  proofReceipt: { id: "proof_1", protocol: "omega-evidence-proof/v0", subject: { kind: "workflow_runtime_provider_conformance", id: "external-graph-runtime" } },
  summary: { ready: true }
};\n`;
    const modulePath = `data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`;
    let stdout = "";
    const code = await workflowRuntimeProviderKitCli([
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
      action: "workflow-runtime-provider-kit.run",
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
      protocol: OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      adapterId: "external-graph-runtime"
    });
    expect(JSON.parse(await readFile(path.join(dir, "release.json"), "utf8"))).toMatchObject({
      kind: "workflow_runtime_provider_conformance",
      passed: true
    });
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json"
    }
  });
}
