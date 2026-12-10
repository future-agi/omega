import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { traceEvent, verifyOmegaEvidenceIntegrity } from "@omega/core";
import { modelCommand, type ModelCommandIo } from "./model-command.js";

/** A kit module file inside the workspace (vitest does not load modules from os.tmpdir()); removed after the test. */
async function workspaceKitModule(source: string): Promise<string> {
  const dir = await mkdtemp(path.join(fileURLToPath(new URL("../", import.meta.url)), ".omega-kit-module-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "kit.mjs");
  await writeFile(file, source);
  return file;
}

describe("model CLI command", () => {
  it("runs a provider smoke call from env-file config and writes a redacted proof receipt", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-smoke-cli-"));
    try {
      const envFile = path.join(tmp, ".env");
      const outFile = path.join(tmp, "model-smoke.receipt.json");
      const secret = "secret-model-key";
      await writeFile(envFile, [
        "export OMEGA_MODEL_BASE_URL=https://models.test/v1 # provider endpoint",
        "OMEGA_MODEL=frontier-test",
        `TEST_MODEL_API_KEY="${secret}" # operator comment`
      ].join("\n"), "utf8");

      let authHeader = "";
      let requestBody: any;
      let stdout = "";
      const io: ModelCommandIo = {
        stdout: {
          write(chunk: string) {
            stdout += chunk;
          }
        },
        fetch: async (_url, init) => {
          authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
          requestBody = JSON.parse(String(init?.body));
          const userMessage = requestBody.messages.find((message: { role: string }) => message.role === "user");
          const challengeResponse = String(userMessage?.content ?? "").replace("Reply with exactly: ", "");
          return Response.json({
            choices: [
              {
                message: {
                  content: challengeResponse
                }
              }
            ]
          });
        }
      };

      const code = await modelCommand([
        "smoke",
        "chat-completions-compatible",
        "--env-file",
        envFile,
        "--api-key-env",
        "TEST_MODEL_API_KEY",
        "--out",
        outFile,
        "--json"
      ], io);
      const result = JSON.parse(stdout);
      const written = JSON.parse(await readFile(outFile, "utf8"));
      // Known issue #80: the --json output carries the receipt release create reads (--model-provider-smoke), so it records a digest.
      expect(verifyOmegaEvidenceIntegrity(result).state).toBe("verified");

      expect(code).toBe(0);
      expect(authHeader).toBe(`Bearer ${secret}`);
      expect(requestBody).toMatchObject({
        model: "frontier-test",
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user", content: expect.stringMatching(/^Reply with exactly: omega live smoke ok mpsc_/) })
        ])
      });
      expect(result).toMatchObject({
        status: "passed",
        provider: {
          id: "gateway",
          kind: "chat-completions-compatible",
          model: "frontier-test",
          credentialRef: "TEST_MODEL_API_KEY",
          live: true
        },
        receipt: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          subject: {
            kind: "model_provider_smoke",
            id: "gateway.smoke"
          },
          metrics: expect.objectContaining({
            challengeBound: true,
            challengePassed: true
          })
        }
      });
      expect(written).toMatchObject(result.receipt);
      expect(stdout).not.toContain(secret);
      expect(JSON.stringify(written)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs an env-gated provider smoke suite and writes an aggregate proof receipt", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-smoke-suite-cli-"));
    try {
      const envFile = path.join(tmp, ".env");
      const configFile = path.join(tmp, "live-smoke.json");
      const receiptFile = path.join(tmp, "live-smoke.receipt.json");
      const suiteFile = path.join(tmp, "live-smoke.suite.json");
      const proofStoreFile = path.join(tmp, "proof-receipts.json");
      const secret = "secret-suite-key";
      await writeFile(envFile, `export TEST_MODEL_API_KEY="${secret}" # operator comment\n`, "utf8");
      await writeFile(configFile, `${JSON.stringify({
        id: "future-agi-live-proof",
        checks: [
          {
            id: "primary-model",
            kind: "model_provider_smoke",
            provider: "chat-completions-compatible",
            baseUrl: "https://models.test/v1",
            model: "frontier-test",
            apiKeyEnv: "TEST_MODEL_API_KEY"
          },
          {
            id: "missing-model",
            kind: "model_provider_smoke",
            provider: "chat-completions-compatible",
            baseUrl: "https://models.test/v1",
            model: "frontier-test",
            apiKeyEnv: "MISSING_MODEL_API_KEY"
          }
        ]
      }, null, 2)}\n`, "utf8");

      let fetchCalls = 0;
      let stdout = "";
      const io: ModelCommandIo = {
        stdout: {
          write(chunk: string) {
            stdout += chunk;
          }
        },
        fetch: async (_url, init) => {
          fetchCalls += 1;
          expect(String(new Headers(init?.headers).get("authorization"))).toBe(`Bearer ${secret}`);
          const requestBody = JSON.parse(String(init?.body));
          const userMessage = requestBody.messages.find((message: { role: string }) => message.role === "user");
          const challengeResponse = String(userMessage?.content ?? "").replace("Reply with exactly: ", "");
          return Response.json({
            choices: [
              {
                message: {
                  content: challengeResponse
                }
              }
            ]
          });
        }
      };

      const code = await modelCommand([
        "smoke-suite",
        "--config",
        configFile,
        "--env-file",
        envFile,
        "--out",
        receiptFile,
        "--suite-out",
        suiteFile,
        "--proof-store",
        proofStoreFile,
        "--proof-tag",
        "release-smoke",
        "--json"
      ], io);
      const result = JSON.parse(stdout);
      const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
      const suite = JSON.parse(await readFile(suiteFile, "utf8"));
      const proofStore = JSON.parse(await readFile(proofStoreFile, "utf8"));

      expect(code).toBe(0);
      expect(fetchCalls).toBe(1);
      expect(result).toMatchObject({
        summary: expect.objectContaining({
          status: "warning",
          checks: 2,
          passedChecks: 1,
          skippedRequiredChecks: 1,
          credentialRefs: ["MISSING_MODEL_API_KEY", "TEST_MODEL_API_KEY"]
        }),
        receipt: expect.objectContaining({
          protocol: "omega-evidence-proof/v0",
          status: "warning",
          surface: "live-proof-suite",
          subject: expect.objectContaining({
            kind: "live_proof_suite",
            id: "future-agi-live-proof"
          })
        })
      });
      expect(result.proofReceiptRecords).toHaveLength(2);
      expect(result.proofReceiptRecords.map((record: { surface: string }) => record.surface).sort()).toEqual([
        "live-proof-suite",
        "model-provider-smoke"
      ]);
      expect(receipt).toMatchObject(result.receipt);
      // Known issue #80: the suite file is release evidence (--live-proof-suite, --model-provider-smoke), so it records a digest.
      expect(verifyOmegaEvidenceIntegrity(suite).state).toBe("verified");
      expect(verifyOmegaEvidenceIntegrity({ ...suite, status: "passed" }).state).toBe("mismatch");
      expect(verifyOmegaEvidenceIntegrity(result).state).toBe("verified"); // --json output, which release create also reads
      expect(suite).toMatchObject({
        protocol: "omega-live-proof-suite/v0",
        checks: [
          expect.objectContaining({ id: "primary-model", status: "passed" }),
          expect.objectContaining({ id: "missing-model", status: "skipped", skipReason: "Missing credential env MISSING_MODEL_API_KEY." })
        ]
      });
      expect(proofStore.records).toHaveLength(2);
      expect(proofStore.records).toEqual(expect.arrayContaining([
        expect.objectContaining({
          surface: "live-proof-suite",
          source: "omega-cli",
          tags: expect.arrayContaining(["live-proof-suite", "model-smoke-suite", "release-smoke"])
        }),
        expect.objectContaining({
          surface: "model-provider-smoke",
          source: "omega-cli",
          tags: expect.arrayContaining(["live-proof-suite-check", "model_provider_smoke", "primary-model", "release-smoke"]),
          metadata: expect.objectContaining({
            suiteId: "future-agi-live-proof",
            checkId: "primary-model",
            recordKind: "check"
          })
        })
      ]));
      expect(stdout).not.toContain(secret);
      expect(JSON.stringify(receipt)).not.toContain(secret);
      expect(JSON.stringify(suite)).not.toContain(secret);
      expect(JSON.stringify(proofStore)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs provider conformance and writes report, release evidence, proof, and proof-ledger record", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-conformance-cli-"));
    try {
      const envFile = path.join(tmp, ".env");
      const kitFile = path.join(tmp, "model-conformance.kit.json");
      const reportFile = path.join(tmp, "model-conformance.report.json");
      const releaseFile = path.join(tmp, "model-conformance.release.json");
      const proofFile = path.join(tmp, "model-conformance.proof.json");
      const proofStoreFile = path.join(tmp, "proof-receipts.json");
      const secret = "secret-conformance-key";
      await writeFile(envFile, [
        "export OMEGA_MODEL_BASE_URL=https://models.test/v1 # provider endpoint",
        "OMEGA_MODEL=frontier-test",
        `TEST_MODEL_API_KEY="${secret}" # operator comment`
      ].join("\n"), "utf8");

      let authHeader = "";
      let stdout = "";
      const io: ModelCommandIo = {
        stdout: {
          write(chunk: string) {
            stdout += chunk;
          }
        },
        fetch: async (_url, init) => {
          authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
          const requestBody = JSON.parse(String(init?.body));
          const userMessage = requestBody.messages.find((message: { role: string }) => message.role === "user");
          const challengeResponse = String(userMessage?.content ?? "").replace("Reply with exactly: ", "");
          return Response.json({
            choices: [
              {
                message: {
                  content: challengeResponse
                }
              }
            ]
          });
        }
      };

      const code = await modelCommand([
        "conformance",
        "chat-completions-compatible",
        "--env-file",
        envFile,
        "--api-key-env",
        "TEST_MODEL_API_KEY",
        "--required-modality",
        "text",
        "--require-live",
        "--package-id",
        "omega-model-provider-test",
        "--adapter-family",
        "chat-compatible",
        "--out",
        kitFile,
        "--report-out",
        reportFile,
        "--release-evidence-out",
        releaseFile,
        "--proof-out",
        proofFile,
        "--proof-store",
        proofStoreFile,
        "--proof-tag",
        "provider-admission",
        "--json"
      ], io);
      const result = JSON.parse(stdout);
      const kit = JSON.parse(await readFile(kitFile, "utf8"));
      const report = JSON.parse(await readFile(reportFile, "utf8"));
      const releaseEvidence = JSON.parse(await readFile(releaseFile, "utf8"));
      const proof = JSON.parse(await readFile(proofFile, "utf8"));
      const proofStore = JSON.parse(await readFile(proofStoreFile, "utf8"));

      expect(code).toBe(0);
      expect(authHeader).toBe(`Bearer ${secret}`);
      expect(result).toMatchObject({
        status: "passed",
        ready: true,
        provider: {
          id: "gateway",
          kind: "chat-completions-compatible",
          model: "frontier-test",
          credentialRef: "TEST_MODEL_API_KEY",
          live: true
        },
        report: {
          protocol: "omega-model-provider-conformance-report/v0",
          providerId: "gateway",
          smoke: {
            status: "passed",
            challengeBound: true,
            challengePassed: true
          }
        },
        releaseEvidence: {
          kind: "model_provider_smoke",
          status: "passed",
          passed: true,
          metadata: expect.objectContaining({
            conformanceReportProtocol: "omega-model-provider-conformance-report/v0",
            conformanceKitProtocol: "omega-model-provider-conformance-kit/v0",
            providerId: "gateway",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-test",
            credentialRef: "TEST_MODEL_API_KEY",
            live: true
          })
        },
        proofReceipt: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          surface: "model-provider-conformance",
          subject: {
            kind: "model_provider_smoke",
            id: "gateway.smoke"
          }
        }
      });
      expect(kit).toMatchObject({
        protocol: "omega-model-provider-conformance-kit/v0",
        status: "passed",
        ready: true
      });
      expect(report).toMatchObject(result.report);
      expect(releaseEvidence).toMatchObject(result.releaseEvidence);
      expect(proof).toMatchObject(result.proofReceipt);
      // Known issue #80: each file release create reads (--model-provider-smoke) records a digest; an edit is a mismatch.
      for (const written of [kit, releaseEvidence, proof]) expect(verifyOmegaEvidenceIntegrity(written).state).toBe("verified");
      expect(verifyOmegaEvidenceIntegrity({ ...releaseEvidence, id: "edited-after-writing" }).state).toBe("mismatch");
      expect(verifyOmegaEvidenceIntegrity(result).state).toBe("verified"); // --json output, which release create also reads
      expect(proofStore.records).toHaveLength(1);
      expect(proofStore.records[0]).toMatchObject({
        surface: "model-provider-conformance",
        source: "omega-cli",
        tags: expect.arrayContaining(["model-provider-conformance", "model_provider_smoke", "gateway", "provider-admission"]),
        metadata: expect.objectContaining({
          command: "omega model conformance",
          providerId: "gateway",
          status: "passed",
          ready: true
        })
      });
      expect(stdout).not.toContain(secret);
      expect(JSON.stringify(kit)).not.toContain(secret);
      expect(JSON.stringify(report)).not.toContain(secret);
      expect(JSON.stringify(releaseEvidence)).not.toContain(secret);
      expect(JSON.stringify(proof)).not.toContain(secret);
      expect(JSON.stringify(proofStore)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs a package-authored provider kit module through the main model command", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-package-kit-cli-"));
    try {
      const envFile = path.join(tmp, ".env");
      const kitFile = path.join(tmp, "package.kit.json");
      const reportFile = path.join(tmp, "package.report.json");
      const releaseFile = path.join(tmp, "package.release.json");
      const proofFile = path.join(tmp, "package.proof.json");
      const summaryFile = path.join(tmp, "package.summary.json");
      const proofStoreFile = path.join(tmp, "proof-receipts.json");
      const secret = "secret-package-kit-key";
      await writeFile(envFile, `TEST_MODEL_API_KEY=${secret}\n`, "utf8");
      const moduleSource = `export default function kit(context) {
  if (context.env.TEST_MODEL_API_KEY !== ${JSON.stringify(secret)}) throw new Error("env-file was not loaded");
  return {
    protocol: "omega-model-provider-conformance-kit/v0",
    providerId: "package-kit-provider",
    checkedAt: "2026-06-01T00:00:00.000Z",
    status: "passed",
    ready: true,
    report: {
      protocol: "omega-model-provider-conformance-report/v0",
      id: "model_provider_conformance_package_kit_provider",
      providerId: "package-kit-provider",
      providerKind: "chat-completions-compatible",
      providerModel: "frontier-kit",
      checkedAt: "2026-06-01T00:00:00.000Z",
      status: "passed",
      ready: true,
      requiredModalities: ["text"],
      supportedModalities: ["text"],
      unsupportedModalities: [],
      smoke: {
        protocol: "omega-model-provider-smoke/v0",
        providerId: "package-kit-provider",
        status: "passed",
        startedAt: "2026-06-01T00:00:00.000Z",
        completedAt: "2026-06-01T00:00:01.000Z",
        durationMs: 1000,
        responseContentLength: 41,
        toolCallCount: 0,
        challengeBound: true,
        challengeId: "mpsc_package_cli",
        challengePassed: true,
        receipt: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          generatedAt: "2026-06-01T00:00:01.000Z",
          surface: "model-provider-smoke",
          subject: { kind: "model_provider_smoke", id: "package-kit-provider.smoke" },
          checks: [{ id: "generate", status: "passed", assertions: ["generated"], summary: "Generate" }],
          metrics: { credentialRef: "TEST_MODEL_API_KEY", live: true }
        }
      },
      gates: [{ id: "model_provider_smoke_receipt", label: "Generate smoke proof", status: "passed", summary: "Provider package-kit-provider generated the expected smoke response." }],
      summary: "Model provider package-kit-provider conformance passed.",
      metadata: { concreteProviderPackage: "@omega/model-package-fixture", adapterFamily: "chat-compatible" }
    },
    releaseEvidence: {
      id: "model_provider_conformance_package_kit_provider",
      kind: "model_provider_smoke",
      status: "passed",
      passed: true,
      metadata: {
        providerId: "package-kit-provider",
        providerKind: "chat-completions-compatible",
        providerModel: "frontier-kit",
        credentialRef: "TEST_MODEL_API_KEY",
        package: "@omega/model-package-fixture",
        adapterFamily: "chat-compatible"
      }
    },
    proofReceipt: {
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      generatedAt: "2026-06-01T00:00:01.000Z",
      surface: "model-provider-conformance",
      subject: {
        kind: "model_provider_smoke",
        id: "package-kit-provider.smoke",
        ref: "model_provider_conformance_package_kit_provider"
      },
      checks: [{ id: "model_provider_smoke_receipt", status: "passed", assertions: ["generated"], summary: "Generate smoke proof" }],
      metrics: { providerId: "package-kit-provider", gates: 1, failedGates: 0 }
    },
    summary: {
      protocol: "omega-model-provider-conformance-kit/v0",
      providerId: "package-kit-provider",
      package: "@omega/model-package-fixture",
      adapterFamily: "chat-compatible",
      status: "passed",
      ready: true,
      gates: 1,
      passedGates: 1,
      failedGates: 0,
      warningGates: 0
    }
  };
}\n`;
      const modulePath = await workspaceKitModule(moduleSource);

      const result = await runModelCommand([
        "kit",
        modulePath,
        "--env-file",
        envFile,
        "--out",
        kitFile,
        "--report-out",
        reportFile,
        "--release-evidence-out",
        releaseFile,
        "--proof-out",
        proofFile,
        "--summary-out",
        summaryFile,
        "--proof-store",
        proofStoreFile,
        "--proof-tag",
        "package-kit-test",
        "--json"
      ]);
      const kit = JSON.parse(await readFile(kitFile, "utf8"));
      const report = JSON.parse(await readFile(reportFile, "utf8"));
      const releaseEvidence = JSON.parse(await readFile(releaseFile, "utf8"));
      const proof = JSON.parse(await readFile(proofFile, "utf8"));
      const summary = JSON.parse(await readFile(summaryFile, "utf8"));
      const proofStore = JSON.parse(await readFile(proofStoreFile, "utf8"));

      expect(result).toMatchObject({
        providerId: "package-kit-provider",
        status: "passed",
        ready: true,
        releaseEvidence: {
          kind: "model_provider_smoke",
          metadata: expect.objectContaining({
            package: "@omega/model-package-fixture",
            adapterFamily: "chat-compatible"
          })
        },
        proofReceipt: {
          protocol: "omega-evidence-proof/v0",
          surface: "model-provider-conformance"
        },
        proofReceiptRecord: expect.objectContaining({
          surface: "model-provider-conformance",
          tags: expect.arrayContaining(["model-provider-conformance", "model_provider_smoke", "package-kit-provider", "package-kit-test"]),
          metadata: expect.objectContaining({
            command: "omega model kit",
            providerId: "package-kit-provider",
            ready: true
          })
        })
      });
      expect(kit).toMatchObject({ protocol: "omega-model-provider-conformance-kit/v0", status: "passed" });
      expect(report).toMatchObject(result.report);
      expect(releaseEvidence).toMatchObject(result.releaseEvidence);
      expect(proof).toMatchObject(result.proofReceipt);
      // Known issue #80: each file release create reads (--model-provider-smoke) records a digest; an edit is a mismatch.
      for (const written of [kit, releaseEvidence, proof]) expect(verifyOmegaEvidenceIntegrity(written).state).toBe("verified");
      expect(verifyOmegaEvidenceIntegrity({ ...releaseEvidence, id: "edited-after-writing" }).state).toBe("mismatch");
      expect(verifyOmegaEvidenceIntegrity(result).state).toBe("verified"); // --json output, which release create also reads
      expect(summary).toMatchObject(result.summary);
      expect(proofStore.records).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(kit)).not.toContain(secret);
      expect(JSON.stringify(proofStore)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs the concrete chat provider package kit through the main model command", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-chat-package-kit-cli-"));
    try {
      const envFile = path.join(tmp, ".env");
      const kitFile = path.join(tmp, "chat.kit.json");
      const reportFile = path.join(tmp, "chat.report.json");
      const releaseFile = path.join(tmp, "chat.release.json");
      const proofFile = path.join(tmp, "chat.proof.json");
      const summaryFile = path.join(tmp, "chat.summary.json");
      const proofStoreFile = path.join(tmp, "proof-receipts.json");
      const secret = "secret-chat-package-kit-key";
      await writeFile(envFile, [
        "OMEGA_MODEL_BASE_URL=https://models.test/v1",
        "OMEGA_MODEL=frontier-chat-test",
        `TEST_MODEL_API_KEY=${secret}`
      ].join("\n"), "utf8");
      let authHeader = "";
      let requestUrl = "";
      const result = await runModelCommand([
        "kit",
        pathToFileURL(path.resolve("../model-chat-provider/src/index.ts")).href,
        "--env-file",
        envFile,
        "--api-key-env",
        "TEST_MODEL_API_KEY",
        "--provider-id",
        "concrete-chat-kit",
        "--require-live",
        "--out",
        kitFile,
        "--report-out",
        reportFile,
        "--release-evidence-out",
        releaseFile,
        "--proof-out",
        proofFile,
        "--summary-out",
        summaryFile,
        "--proof-store",
        proofStoreFile,
        "--proof-tag",
        "concrete-chat-kit",
        "--json"
      ], {
        fetch: async (input, init) => {
          requestUrl = String(input);
          authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
          const requestBody = JSON.parse(String(init?.body)) as { readonly messages: readonly { readonly content: string }[] };
          const last = requestBody.messages.at(-1)?.content ?? "";
          return Response.json({ choices: [{ message: { content: last.replace("Reply with exactly: ", "") } }] });
        }
      });
      const kit = JSON.parse(await readFile(kitFile, "utf8"));
      const report = JSON.parse(await readFile(reportFile, "utf8"));
      const releaseEvidence = JSON.parse(await readFile(releaseFile, "utf8"));
      const proof = JSON.parse(await readFile(proofFile, "utf8"));
      const summary = JSON.parse(await readFile(summaryFile, "utf8"));
      const proofStore = JSON.parse(await readFile(proofStoreFile, "utf8"));

      expect(requestUrl).toBe("https://models.test/v1/chat/completions");
      expect(authHeader).toBe(`Bearer ${secret}`);
      expect(result).toMatchObject({
        providerId: "concrete-chat-kit",
        status: "passed",
        ready: true,
        report: {
          protocol: "omega-model-provider-conformance-report/v0",
          providerId: "concrete-chat-kit",
          providerKind: "chat-completions-compatible",
          providerModel: "frontier-chat-test",
          status: "passed",
          ready: true
        },
        releaseEvidence: {
          kind: "model_provider_smoke",
          status: "passed",
          passed: true,
          metadata: expect.objectContaining({
            package: "@omega/model-chat-provider",
            adapterFamily: "chat-compatible",
            providerId: "concrete-chat-kit",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-chat-test",
            credentialRef: "TEST_MODEL_API_KEY"
          })
        },
        proofReceipt: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          surface: "model-provider-conformance",
          subject: expect.objectContaining({
            kind: "model_provider_smoke",
            id: "concrete-chat-kit.smoke"
          })
        },
        summary: {
          package: "@omega/model-chat-provider",
          adapterFamily: "chat-compatible",
          failedGates: 0,
          noSecretGate: "passed"
        },
        proofReceiptRecord: expect.objectContaining({
          surface: "model-provider-conformance",
          tags: expect.arrayContaining(["model-provider-conformance", "model_provider_smoke", "concrete-chat-kit"]),
          metadata: expect.objectContaining({ command: "omega model kit", ready: true })
        })
      });
      expect(kit).toMatchObject({ protocol: "omega-model-provider-conformance-kit/v0", status: "passed", ready: true });
      expect(report).toMatchObject(result.report);
      expect(releaseEvidence).toMatchObject(result.releaseEvidence);
      expect(proof).toMatchObject(result.proofReceipt);
      expect(summary).toMatchObject(result.summary);
      expect(proofStore.records).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(kit)).not.toContain(secret);
      expect(JSON.stringify(report)).not.toContain(secret);
      expect(JSON.stringify(releaseEvidence)).not.toContain(secret);
      expect(JSON.stringify(proof)).not.toContain(secret);
      expect(JSON.stringify(proofStore)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs the concrete response provider package kit through the main model command", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-response-package-kit-cli-"));
    try {
      const envFile = path.join(tmp, ".env");
      const kitFile = path.join(tmp, "response.kit.json");
      const reportFile = path.join(tmp, "response.report.json");
      const releaseFile = path.join(tmp, "response.release.json");
      const proofFile = path.join(tmp, "response.proof.json");
      const summaryFile = path.join(tmp, "response.summary.json");
      const proofStoreFile = path.join(tmp, "proof-receipts.json");
      const secret = "secret-response-package-kit-key";
      await writeFile(envFile, [
        "OMEGA_MODEL_BASE_URL=https://models.test/v1",
        "OMEGA_MODEL=frontier-response-test",
        `TEST_MODEL_API_KEY=${secret}`
      ].join("\n"), "utf8");
      let authHeader = "";
      let requestUrl = "";
      const result = await runModelCommand([
        "kit",
        pathToFileURL(path.resolve("../model-response-provider/src/index.ts")).href,
        "--env-file",
        envFile,
        "--api-key-env",
        "TEST_MODEL_API_KEY",
        "--provider-id",
        "concrete-response-kit",
        "--require-live",
        "--out",
        kitFile,
        "--report-out",
        reportFile,
        "--release-evidence-out",
        releaseFile,
        "--proof-out",
        proofFile,
        "--summary-out",
        summaryFile,
        "--proof-store",
        proofStoreFile,
        "--proof-tag",
        "concrete-response-kit",
        "--json"
      ], {
        fetch: async (input, init) => {
          requestUrl = String(input);
          authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
          const requestBody = JSON.parse(String(init?.body)) as { readonly input: readonly { readonly content: string }[] };
          const last = requestBody.input.at(-1)?.content ?? "";
          return Response.json({ output_text: last.replace("Reply with exactly: ", "") });
        }
      });
      const kit = JSON.parse(await readFile(kitFile, "utf8"));
      const report = JSON.parse(await readFile(reportFile, "utf8"));
      const releaseEvidence = JSON.parse(await readFile(releaseFile, "utf8"));
      const proof = JSON.parse(await readFile(proofFile, "utf8"));
      const summary = JSON.parse(await readFile(summaryFile, "utf8"));
      const proofStore = JSON.parse(await readFile(proofStoreFile, "utf8"));

      expect(requestUrl).toBe("https://models.test/v1/responses");
      expect(authHeader).toBe(`Bearer ${secret}`);
      expect(result).toMatchObject({
        providerId: "concrete-response-kit",
        status: "passed",
        ready: true,
        report: {
          protocol: "omega-model-provider-conformance-report/v0",
          providerId: "concrete-response-kit",
          providerKind: "responses-compatible",
          providerModel: "frontier-response-test",
          status: "passed",
          ready: true
        },
        releaseEvidence: {
          kind: "model_provider_smoke",
          status: "passed",
          passed: true,
          metadata: expect.objectContaining({
            package: "@omega/model-response-provider",
            adapterFamily: "response-compatible",
            providerId: "concrete-response-kit",
            providerKind: "responses-compatible",
            providerModel: "frontier-response-test",
            credentialRef: "TEST_MODEL_API_KEY"
          })
        },
        proofReceipt: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          surface: "model-provider-conformance",
          subject: expect.objectContaining({
            kind: "model_provider_smoke",
            id: "concrete-response-kit.smoke"
          })
        },
        summary: {
          package: "@omega/model-response-provider",
          adapterFamily: "response-compatible",
          failedGates: 0,
          noSecretGate: "passed"
        },
        proofReceiptRecord: expect.objectContaining({
          surface: "model-provider-conformance",
          tags: expect.arrayContaining(["model-provider-conformance", "model_provider_smoke", "concrete-response-kit"]),
          metadata: expect.objectContaining({ command: "omega model kit", ready: true })
        })
      });
      expect(kit).toMatchObject({ protocol: "omega-model-provider-conformance-kit/v0", status: "passed", ready: true });
      expect(report).toMatchObject(result.report);
      expect(releaseEvidence).toMatchObject(result.releaseEvidence);
      expect(proof).toMatchObject(result.proofReceipt);
      expect(summary).toMatchObject(result.summary);
      expect(proofStore.records).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(kit)).not.toContain(secret);
      expect(JSON.stringify(report)).not.toContain(secret);
      expect(JSON.stringify(releaseEvidence)).not.toContain(secret);
      expect(JSON.stringify(proof)).not.toContain(secret);
      expect(JSON.stringify(proofStore)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("creates a route optimization recommendation from trace evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-route-cli-"));
    try {
      const traceFile = path.join(tmp, "traces.json");
      const outFile = path.join(tmp, "route-policy.json");
      await writeFile(traceFile, `${JSON.stringify(routeTraceEvents(), null, 2)}\n`, "utf8");

      const result = await runModelCommand([
        "route-optimize",
        "--trace-file",
        traceFile,
        "--router-id",
        "adaptive-model",
        "--out",
        outFile,
        "--json"
      ]);
      const written = JSON.parse(await readFile(outFile, "utf8"));

      expect(result.recommendation).toMatchObject({
        action: "promote-stable-provider",
        routerId: "adaptive-model",
        recommendedPolicy: {
          id: "learned-adaptive-model-routing-policy"
        },
        evalGate: {
          kind: "model.route",
          params: {
            routerId: "adaptive-model",
            rankedProviderIds: ["vision-stable"]
          }
        }
      });
      expect(written).toMatchObject({
        action: "promote-stable-provider"
      });
      expect(written.routePriorities).toEqual(expect.arrayContaining([
        expect.objectContaining({
          providerId: "vision-stable",
          priority: 10
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("records and reviews route optimization recommendations as route policies", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-route-policy-cli-"));
    try {
      const traceFile = path.join(tmp, "traces.json");
      const recommendationFile = path.join(tmp, "route-policy.json");
      const storeFile = path.join(tmp, "model-route-policies.json");
      await writeFile(traceFile, `${JSON.stringify(routeTraceEvents(), null, 2)}\n`, "utf8");

      await runModelCommand([
        "route-optimize",
        "--trace-file",
        traceFile,
        "--router-id",
        "adaptive-model",
        "--out",
        recommendationFile,
        "--json"
      ]);

      const applied = await runModelCommand([
        "route-policy",
        "apply",
        "--recommendation",
        recommendationFile,
        "--store",
        storeFile,
        "--status",
        "accepted",
        "--reviewer",
        "lead",
        "--json"
      ]);

      expect(applied.application).toMatchObject({
        ready: true,
        status: "accepted",
        routerId: "adaptive-model"
      });
      expect(applied.policy).toMatchObject({
        status: "accepted",
        reviewerId: "lead",
        version: 1
      });
      expect(applied.routerPatch.rollbackPolicyRecordId).toBeUndefined();
      expect(applied.routerPatch.routePriorities).toEqual(expect.arrayContaining([
        expect.objectContaining({
          providerId: "vision-stable",
          priority: 10
        })
      ]));

      const promoted = await runModelCommand([
        "route-policy",
        "promote",
        applied.policy.id,
        "--store",
        storeFile,
        "--reviewer",
        "lead",
        "--json"
      ]);
      expect(promoted.policy).toMatchObject({
        id: applied.policy.id,
        status: "promoted",
        reviewerId: "lead"
      });

      const listed = await runModelCommand([
        "route-policy",
        "list",
        "--store",
        storeFile,
        "--status",
        "promoted",
        "--json"
      ]);
      expect(listed).toMatchObject({
        count: 1,
        policies: [expect.objectContaining({ id: applied.policy.id, status: "promoted" })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rehearses and applies route policy rollback", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-route-rollback-cli-"));
    try {
      const firstTraceFile = path.join(tmp, "traces-v1.json");
      const secondTraceFile = path.join(tmp, "traces-v2.json");
      const firstRecommendationFile = path.join(tmp, "route-policy-v1.json");
      const secondRecommendationFile = path.join(tmp, "route-policy-v2.json");
      const rehearsalFile = path.join(tmp, "rollback.rehearsal.json");
      const storeFile = path.join(tmp, "model-route-policies.json");
      await writeFile(firstTraceFile, `${JSON.stringify(routeTraceEvents("vision-stable"), null, 2)}\n`, "utf8");
      await writeFile(secondTraceFile, `${JSON.stringify(routeTraceEvents("stable-text"), null, 2)}\n`, "utf8");

      await runModelCommand([
        "route-optimize",
        "--trace-file",
        firstTraceFile,
        "--router-id",
        "adaptive-model",
        "--learned-policy-id",
        "learned-routing-v1",
        "--out",
        firstRecommendationFile,
        "--json"
      ]);
      const first = await runModelCommand([
        "route-policy",
        "apply",
        "--recommendation",
        firstRecommendationFile,
        "--store",
        storeFile,
        "--status",
        "accepted",
        "--reviewer",
        "lead",
        "--json"
      ]);
      await runModelCommand([
        "route-optimize",
        "--trace-file",
        secondTraceFile,
        "--router-id",
        "adaptive-model",
        "--learned-policy-id",
        "learned-routing-v2",
        "--out",
        secondRecommendationFile,
        "--json"
      ]);
      const second = await runModelCommand([
        "route-policy",
        "apply",
        "--recommendation",
        secondRecommendationFile,
        "--store",
        storeFile,
        "--policy-id",
        first.policy.policyId,
        "--status",
        "promoted",
        "--reviewer",
        "lead",
        "--json"
      ]);

      const rehearsal = await runModelCommand([
        "route-policy",
        "rollback-rehearse",
        second.policy.id,
        "--store",
        storeFile,
        "--out",
        rehearsalFile,
        "--json"
      ]);
      expect(rehearsal.rehearsal).toMatchObject({
        status: "ready",
        restorable: true,
        currentPolicyRecordId: second.policy.id,
        rollbackPolicyRecordId: first.policy.id
      });

      const rollback = await runModelCommand([
        "route-policy",
        "rollback",
        second.policy.id,
        "--store",
        storeFile,
        "--rehearsal",
        rehearsalFile,
        "--execute",
        "--approved",
        "--approval-id",
        "approval-route-rollback",
        "--approved-by",
        "lead",
        "--reason",
        "Restore stable route.",
        "--json"
      ]);
      expect(rollback).toMatchObject({
        application: {
          status: "applied",
          passed: true,
          rollbackPolicyRecordId: first.policy.id
        },
        restoredPolicy: {
          id: first.policy.id,
          status: "promoted",
          reviewerId: "lead"
        },
        retiredPolicy: {
          id: second.policy.id,
          status: "retired",
          reviewerId: "lead"
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("compares route policy against production traces", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-route-compare-cli-"));
    try {
      const baselineTraceFile = path.join(tmp, "traces-v1.json");
      const currentTraceFile = path.join(tmp, "traces-v2.json");
      const productionTraceFile = path.join(tmp, "production-traces.json");
      const baselineRecommendationFile = path.join(tmp, "route-policy-v1.json");
      const currentRecommendationFile = path.join(tmp, "route-policy-v2.json");
      const comparisonFile = path.join(tmp, "route-policy.compare.json");
      const storeFile = path.join(tmp, "model-route-policies.json");
      await writeFile(baselineTraceFile, `${JSON.stringify(routeTraceEvents("vision-stable"), null, 2)}\n`, "utf8");
      await writeFile(currentTraceFile, `${JSON.stringify(routeTraceEvents("stable-text"), null, 2)}\n`, "utf8");
      await writeFile(productionTraceFile, `${JSON.stringify(driftedRouteTraceEvents("unstable-text", "learned-routing-v2"), null, 2)}\n`, "utf8");

      await runModelCommand([
        "route-optimize",
        "--trace-file",
        baselineTraceFile,
        "--router-id",
        "adaptive-model",
        "--learned-policy-id",
        "learned-routing-v1",
        "--out",
        baselineRecommendationFile,
        "--json"
      ]);
      const baseline = await runModelCommand([
        "route-policy",
        "apply",
        "--recommendation",
        baselineRecommendationFile,
        "--store",
        storeFile,
        "--status",
        "accepted",
        "--json"
      ]);
      await runModelCommand([
        "route-optimize",
        "--trace-file",
        currentTraceFile,
        "--router-id",
        "adaptive-model",
        "--learned-policy-id",
        "learned-routing-v2",
        "--out",
        currentRecommendationFile,
        "--json"
      ]);
      const current = await runModelCommand([
        "route-policy",
        "apply",
        "--recommendation",
        currentRecommendationFile,
        "--store",
        storeFile,
        "--policy-id",
        baseline.policy.policyId,
        "--status",
        "promoted",
        "--json"
      ]);

      const comparison = await runModelCommand([
        "route-policy",
        "compare-production",
        current.policy.id,
        "--store",
        storeFile,
        "--trace-file",
        productionTraceFile,
        "--min-observed-calls",
        "3",
        "--max-fallback-rate",
        "0.2",
        "--min-expected-provider-selection-rate",
        "0.75",
        "--require-policy-id-match",
        "--out",
        comparisonFile,
        "--json"
      ]);
      const written = JSON.parse(await readFile(comparisonFile, "utf8"));

      expect(comparison.comparison).toMatchObject({
        status: "rollback_recommended",
        rollbackRecommended: true,
        policyRecordId: current.policy.id,
        rollbackPolicyRecordId: baseline.policy.id,
        observed: {
          fallbackRate: 1,
          selectedProviderIds: ["unstable-text"]
        }
      });
      expect(written).toMatchObject({
        id: comparison.comparison.id,
        status: "rollback_recommended"
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs scheduled route drift worker over policy memory", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-route-worker-cli-"));
    try {
      const baselineTraceFile = path.join(tmp, "traces-v1.json");
      const currentTraceFile = path.join(tmp, "traces-v2.json");
      const productionTraceFile = path.join(tmp, "production-traces.json");
      const baselineRecommendationFile = path.join(tmp, "route-policy-v1.json");
      const currentRecommendationFile = path.join(tmp, "route-policy-v2.json");
      const storeFile = path.join(tmp, "model-route-policies.json");
      const workerStoreFile = path.join(tmp, "model-route-drift-worker-runs.json");
      await writeFile(baselineTraceFile, `${JSON.stringify(routeTraceEvents("vision-stable"), null, 2)}\n`, "utf8");
      await writeFile(currentTraceFile, `${JSON.stringify(routeTraceEvents("stable-text"), null, 2)}\n`, "utf8");
      await writeFile(productionTraceFile, `${JSON.stringify(driftedRouteTraceEvents("unstable-text", "learned-routing-v2"), null, 2)}\n`, "utf8");

      await runModelCommand([
        "route-optimize",
        "--trace-file",
        baselineTraceFile,
        "--router-id",
        "adaptive-model",
        "--learned-policy-id",
        "learned-routing-v1",
        "--out",
        baselineRecommendationFile,
        "--json"
      ]);
      const baseline = await runModelCommand([
        "route-policy",
        "apply",
        "--recommendation",
        baselineRecommendationFile,
        "--store",
        storeFile,
        "--status",
        "accepted",
        "--json"
      ]);
      await runModelCommand([
        "route-optimize",
        "--trace-file",
        currentTraceFile,
        "--router-id",
        "adaptive-model",
        "--learned-policy-id",
        "learned-routing-v2",
        "--out",
        currentRecommendationFile,
        "--json"
      ]);
      const current = await runModelCommand([
        "route-policy",
        "apply",
        "--recommendation",
        currentRecommendationFile,
        "--store",
        storeFile,
        "--policy-id",
        baseline.policy.policyId,
        "--status",
        "promoted",
        "--json"
      ]);

      const worker = await runModelCommand([
        "route-policy",
        "drift-worker",
        current.policy.id,
        "--store",
        storeFile,
        "--worker-run-store",
        workerStoreFile,
        "--trace-file",
        productionTraceFile,
        "--schedule-id",
        "route-drift-cli",
        "--min-observed-calls",
        "3",
        "--max-fallback-rate",
        "0.2",
        "--min-expected-provider-selection-rate",
        "0.75",
        "--dispatch-alerts",
        "--json"
      ]);
      const listed = await runModelCommand([
        "route-policy",
        "drift-worker-runs",
        "--worker-run-store",
        workerStoreFile,
        "--schedule-id",
        "route-drift-cli",
        "--json"
      ]);

      expect(worker).toMatchObject({
        workerRun: {
          status: "attention_required",
          comparisons: [expect.objectContaining({
            policyRecordId: current.policy.id,
            status: "rollback_recommended"
          })],
          dispatchResult: {
            status: "dry_run"
          }
        },
        summary: {
          rollbackRecommended: 1,
          dispatchStatus: "dry_run"
        }
      });
      expect(listed).toMatchObject({
        count: 1,
        workerRuns: [expect.objectContaining({ id: worker.workerRun.id, status: "attention_required" })]
      });

      // --execute-dispatch sends the default console sink's delivery: one JSON line, on stderr under --json
      // so the command's JSON on stdout still parses, and the dispatch is recorded sent.
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      let executed: any;
      let printed = "";
      try {
        executed = await runModelCommand([
          "route-policy", "drift-worker", current.policy.id,
          "--store", storeFile,
          "--worker-run-store", workerStoreFile,
          "--trace-file", productionTraceFile,
          "--schedule-id", "route-drift-cli",
          "--min-observed-calls", "3",
          "--max-fallback-rate", "0.2",
          "--min-expected-provider-selection-rate", "0.75",
          "--dispatch-alerts", "--execute-dispatch", "--force",
          "--json"
        ]);
        printed = stderr.mock.calls.map((call) => String(call[0])).join("");
      } finally {
        stderr.mockRestore();
      }
      expect(executed.workerRun.dispatchResult).toMatchObject({ status: "sent", records: [expect.objectContaining({ status: "sent", sinkKind: "console" })] });
      const lines = printed.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ sinkKind: "console", policyRecordId: current.policy.id });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runModelCommand(args: string[], overrides: Omit<ModelCommandIo, "stdout"> = {}): Promise<any> {
  let stdout = "";
  const io: ModelCommandIo = {
    ...overrides,
    stdout: {
      write(chunk: string) {
        stdout += chunk;
      }
    }
  };
  const code = await modelCommand(args, io);
  expect(code).toBe(0);
  return JSON.parse(stdout);
}

function routeTraceEvents(preferredProvider = "vision-stable") {
  const traceId = `trace_model_route_cli_${preferredProvider}`;
  const runId = `run_model_route_cli_${preferredProvider}`;
  return [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn: 0,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: 0,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId: preferredProvider,
        policyId: "ordered",
        candidateProviderIds: ["cheap-text", preferredProvider],
        rankedProviderIds: ["cheap-text", preferredProvider],
        attempt: 2,
        fallbackFailures: ["cheap-text: unavailable"]
      }
    }),
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn: 1,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: 1,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId: preferredProvider,
        policyId: "ordered",
        candidateProviderIds: ["cheap-text", preferredProvider],
        rankedProviderIds: ["cheap-text", preferredProvider],
        attempt: 2,
        fallbackFailures: ["cheap-text: unavailable"]
      }
    }),
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn: 2,
      requiredModalities: ["text", "image"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: 2,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId: preferredProvider,
        policyId: "ordered",
        candidateProviderIds: [preferredProvider],
        rankedProviderIds: [preferredProvider],
        attempt: 1,
        fallbackFailures: []
      }
    })
  ];
}

function driftedRouteTraceEvents(providerId: string, policyId: string) {
  const traceId = `trace_model_route_cli_drifted_${providerId}`;
  const runId = `run_model_route_cli_drifted_${providerId}`;
  return [0, 1, 2].flatMap((turn) => [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId,
        policyId,
        candidateProviderIds: ["stable-text", providerId],
        rankedProviderIds: ["stable-text", providerId],
        attempt: 2,
        fallbackFailures: ["stable-text: timeout"]
      }
    })
  ]);
}

describe("model smoke-suite --require-live means a live provider answered (MZ-10)", () => {
  function captured(env: Readonly<Record<string, string | undefined>>, fetchImpl?: typeof fetch): {
    readonly io: ModelCommandIo;
    readonly text: () => string;
  } {
    let stdout = "";
    return {
      io: { stdout: { write: (chunk: string) => { stdout += chunk; } }, env, ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}) },
      text: () => stdout
    };
  }

  it("fails when the only passing check is the offline echo provider (fresh env, no OMEGA_MODEL_*)", async () => {
    const run = captured({});
    // Pre-fix this resolved with exit 0: status passed, one echo check, metadata.live false.
    await expect(modelCommand(["smoke-suite", "--require-live", "--json"], run.io)).rejects.toThrow(
      /did not satisfy --require-live[\s\S]*live provider/
    );
    const result = JSON.parse(run.text()) as { suite: { checks: { metadata?: { live?: boolean } }[] } };
    expect(result.suite.checks.map((check) => check.metadata?.live)).toEqual([false]);
  });

  it("without --require-live the offline echo suite still passes (unchanged)", async () => {
    const run = captured({});
    expect(await modelCommand(["smoke-suite", "--json"], run.io)).toBe(0);
  });

  it("passes with a configured OpenAI-compatible endpoint that answers (live: true)", async () => {
    const fakeServer: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
      const user = body.messages.find((message) => message.role === "user");
      return Response.json({ choices: [{ message: { content: String(user?.content ?? "").replace("Reply with exactly: ", "") } }] });
    };
    const run = captured({ OMEGA_MODEL_API_KEY: "test-key" }, fakeServer);
    expect(await modelCommand([
      "smoke-suite",
      "chat-completions-compatible",
      "--base-url",
      "https://models.test/v1",
      "--model",
      "frontier-test",
      "--require-live",
      "--json"
    ], run.io)).toBe(0);
    const result = JSON.parse(run.text()) as { suite: { status: string; checks: { status: string; metadata?: { live?: boolean } }[] } };
    expect(result.suite.status).toBe("passed");
    expect(result.suite.checks).toEqual([expect.objectContaining({ status: "passed", metadata: expect.objectContaining({ live: true }) })]);
    expect(run.text()).not.toContain("test-key");
  });
});

describe("model help and compare-production say what the commands really need (MZ-23, SDK-B17, SDK-B18)", () => {
  it("compare-production on a single-version policy explains there is no previous version to roll back to", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-route-single-"));
    try {
      const traceFile = path.join(tmp, "traces.json");
      const productionTraceFile = path.join(tmp, "production-traces.json");
      const recommendationFile = path.join(tmp, "route-policy.json");
      const storeFile = path.join(tmp, "model-route-policies.json");
      await writeFile(traceFile, `${JSON.stringify(routeTraceEvents("stable-text"), null, 2)}\n`, "utf8");
      await writeFile(productionTraceFile, `${JSON.stringify(driftedRouteTraceEvents("unstable-text", "learned-routing-v1"), null, 2)}\n`, "utf8");
      await runModelCommand(["route-optimize", "--trace-file", traceFile, "--router-id", "adaptive-model", "--learned-policy-id", "learned-routing-v1", "--out", recommendationFile, "--json"]);
      const applied = await runModelCommand(["route-policy", "apply", "--recommendation", recommendationFile, "--store", storeFile, "--status", "promoted", "--json"]);
      const compareArgs = [
        "route-policy", "compare-production", applied.policy.id, "--store", storeFile, "--trace-file", productionTraceFile,
        "--min-observed-calls", "3", "--max-fallback-rate", "0.2"
      ];

      const json = await runModelCommand([...compareArgs, "--json"]);
      expect(json.comparison).toMatchObject({ status: "rollback_recommended", rollbackRecommended: false });

      let text = "";
      expect(await modelCommand(compareArgs, { stdout: { write: (chunk: string) => { text += chunk; } } })).toBe(0);
      expect(text).toContain("production comparison: rollback_recommended");
      // Pre-fix the next line read "rollback recommended: no", contradicting the status line above it.
      expect(text).toContain("rollback recommended: no previous version (retire or re-plan)");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("model help says route-policy commands read --store and kit takes a module path", async () => {
    let text = "";
    expect(await modelCommand(["--help"], { stdout: { write: (chunk: string) => { text += chunk; } } })).toBe(0);
    expect(text).toContain("pass the same --store to get, promote, retire");
    expect(text).toContain("Model kit loads <kit-module> as a path to a JavaScript module file");
    await expect(modelCommand(["kit"], { stdout: { write: () => undefined } })).rejects.toThrow("omega model kit <path-to-kit-module>");
  });

  it("every model subcommand answers --help and -h with the model help, without running", async () => {
    let fetches = 0;
    for (const args of [
      ["smoke", "--help"],
      ["smoke", "chat-completions-compatible", "--base-url", "https://models.test/v1", "-h"],
      ["smoke-suite", "--help"],
      ["conformance", "--help"],
      ["kit", "--help"],
      ["route-optimize", "--help"],
      ["route-policy", "list", "--help"]
    ]) {
      let text = "";
      const io: ModelCommandIo = {
        stdout: { write: (chunk: string) => { text += chunk; } },
        fetch: async () => {
          fetches += 1;
          return new Response("{}", { status: 500 });
        }
      };
      expect(await modelCommand(args, io), args.join(" ")).toBe(0);
      expect(text, args.join(" ")).toContain("omega model smoke ");
      expect(text, args.join(" ")).not.toContain("model provider smoke:");
    }
    expect(fetches).toBe(0);
  });

  it("conformance and kit exit 1 on a warning verdict by default; --allow-warning-receipt exits 0", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-warning-"));
    try {
      const quiet: ModelCommandIo = { stdout: { write: () => undefined } };
      // The echo provider is offline: the live gate is skipped, so the verdict is a warning, which is not ready.
      let json = "";
      await expect(modelCommand(["conformance", "echo", "--json"], { stdout: { write: (chunk: string) => { json += chunk; } } }))
        .rejects.toThrow("Model provider conformance ended with a warning for echo (not ready). Pass --allow-warning-receipt to exit 0.");
      // The report is still printed before the command fails.
      expect(JSON.parse(json).status).toBe("warning");
      await expect(modelCommand(["conformance", "echo", "--allow-warning-receipt"], quiet)).resolves.toBe(0);
      // --fail-on-warning is still accepted; it asks for what is now the default.
      await expect(modelCommand(["conformance", "echo", "--fail-on-warning"], quiet))
        .rejects.toThrow("Model provider conformance ended with a warning for echo (not ready).");
      // --allow-failed-receipt covers a failed verdict and a warning, as for omega model smoke.
      await expect(modelCommand(["conformance", "echo", "--allow-failed-receipt"], quiet)).resolves.toBe(0);

      // A kit module that hands over provider options: the kit runs conformance offline, so it warns too.
      const kitSource = [
        "export default function kit() {",
        "  return { provider: { id: 'warn-kit', supports: ['text'], async generate(request) {",
        "    const text = String(request.messages.at(-1)?.content ?? '').replace('Reply with exactly: ', '');",
        "    return { content: text };",
        "  } } };",
        "}"
      ].join("\n");
      const kitModule = await workspaceKitModule(kitSource);
      let kitJson = "";
      await expect(modelCommand(["kit", kitModule, "--json"], { stdout: { write: (chunk: string) => { kitJson += chunk; } } }))
        .rejects.toThrow("Model provider package kit ended with a warning for warn-kit (not ready). Pass --allow-warning-receipt to exit 0.");
      expect(JSON.parse(kitJson).status).toBe("warning");
      await expect(modelCommand(["kit", kitModule, "--allow-warning-receipt"], quiet)).resolves.toBe(0);
      await expect(modelCommand(["kit", kitModule, "--fail-on-warning"], quiet))
        .rejects.toThrow("Model provider package kit ended with a warning for warn-kit (not ready).");
      await expect(modelCommand(["kit", kitModule, "--allow-failed-receipt"], quiet)).resolves.toBe(0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
