import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyOmegaEvidenceIntegrity } from "@omega/core";
import { releaseCommand, type ReleaseCommandIo } from "./release-command.js";
import { runtimeSessionCommand, type RuntimeSessionCommandIo } from "./runtime-session-command.js";

interface CapturedRuntimeSessionRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

describe("runtime-session CLI command", () => {
  it("runs communication evals against server-owned native runtime sessions", async () => {
    process.env.OMEGA_RUNTIME_SESSION_TEST_KEY = "runtime-secret";
    const harness = createRuntimeSessionHarness(() => ({
      result: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "native runtime cli",
        passed: true,
        score: 1,
        passThreshold: 1
      },
      summary: {
        nextActions: []
      },
      workflowEvalResult: {
        passed: true
      },
      proofRecord: {
        id: "opr-cli-runtime-session-communication",
        status: "passed",
        surface: "runtime-session-communication-eval"
      }
    }));

    const code = await runtimeSessionCommand([
      "communication-eval",
      "native runtime cli",
      "--server",
      "http://omega.test/",
      "--server-api-key-env",
      "OMEGA_RUNTIME_SESSION_TEST_KEY",
      "--communication-profile-json",
      "{\"id\":\"cli-runtime-communication\",\"minMessages\":1}",
      "--adapt",
      "--strictness",
      "balanced",
      "--proof-record-id",
      "opr-cli-runtime-session-communication",
      "--proof-source",
      "cli-runtime-session",
      "--proof-tag",
      "cli-proof",
      "--metadata-json",
      "{\"source\":\"cli-test\"}",
      "--check",
      "--json"
    ], harness.io);

    expect(code).toBe(0);
    expect(harness.outputJson()).toMatchObject({
      result: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "native runtime cli",
        passed: true
      }
    });
    expect(harness.requests).toEqual([
      {
        url: "http://omega.test/runtime-sessions/native%20runtime%20cli/communication-eval",
        method: "POST",
        headers: {
          authorization: "Bearer runtime-secret",
          "content-type": "application/json"
        },
        body: {
          communicationProfile: {
            id: "cli-runtime-communication",
            minMessages: 1
          },
          strictness: "balanced",
          adaptCommunication: true,
          saveProofReceipt: true,
          proofRecordId: "opr-cli-runtime-session-communication",
          proofSource: "cli-runtime-session",
          proofTags: ["cli-proof"],
          metadata: {
            source: "cli-test"
          }
        }
      }
    ]);
  });

  it("returns a check failure when communication evidence does not pass", async () => {
    const harness = createRuntimeSessionHarness(() => ({
      result: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "native-runtime-empty",
        passed: false,
        score: 0,
        passThreshold: 1
      },
      summary: {
        nextActions: ["required:capture_protocol_trace:Capture protocol trace"]
      }
    }));

    const code = await runtimeSessionCommand([
      "eval",
      "native-runtime-empty",
      "--server",
      "http://omega.test",
      "--check",
      "--json"
    ], harness.io);

    expect(code).toBe(1);
    expect(harness.requests[0]?.url).toBe("http://omega.test/runtime-sessions/native-runtime-empty/communication-eval");
    expect(harness.requests[0]?.body).toMatchObject({
      saveProofReceipt: true
    });
  });

  it("can opt runtime-session communication evals out of proof-ledger persistence", async () => {
    const harness = createRuntimeSessionHarness(() => ({
      result: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "native-runtime-dry-run",
        passed: true,
        score: 1,
        passThreshold: 1
      },
      summary: {
        nextActions: []
      }
    }));

    const code = await runtimeSessionCommand([
      "communication-eval",
      "native-runtime-dry-run",
      "--server",
      "http://omega.test",
      "--no-save-proof",
      "--json"
    ], harness.io);

    expect(code).toBe(0);
    expect(harness.requests[0]?.body).toMatchObject({
      saveProofReceipt: false
    });
  });

  it("writes split runtime-session communication proof artifacts for release pipelines", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-session-cli-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const proofPath = path.join(tmp, "runtime-session-communication.proof.json");
    const workflowEvalPath = path.join(tmp, "runtime-session-communication.workflow-eval.json");
    const workflowEvalResult = {
      id: "workflow_eval_native_runtime_split",
      workflowId: "runtime-session-communication-native-runtime-split",
      passed: true,
      score: 1,
      passedCases: 1,
      failedCases: 0,
      caseResults: [],
      metadata: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "native-runtime-split"
      }
    };
    const harness = createRuntimeSessionHarness(() => ({
      result: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "native-runtime-split",
        passed: true,
        score: 1,
        passThreshold: 1
      },
      summary: {
        nextActions: []
      },
      workflowEvalResult,
      proofReceipt: {
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        surface: "runtime-session-communication-eval",
        subject: {
          kind: "runtime_session_communication_eval",
          id: "runtime_session_communication_eval_native_runtime_split",
          ref: "workflow_eval_native_runtime_split"
        },
        metadata: {
          workflowEvalResult
        }
      }
    }));

    const code = await runtimeSessionCommand([
      "communication-eval",
      "native-runtime-split",
      "--server",
      "http://omega.test",
      "--proof-out",
      proofPath,
      "--workflow-eval-out",
      workflowEvalPath,
      "--json"
    ], harness.io);

    expect(code).toBe(0);
    expect(JSON.parse(await readFile(proofPath, "utf8"))).toMatchObject({
      protocol: "omega-evidence-proof/v0",
      surface: "runtime-session-communication-eval",
      subject: {
        ref: "workflow_eval_native_runtime_split"
      }
    });
    expect(JSON.parse(await readFile(workflowEvalPath, "utf8"))).toMatchObject({
      id: "workflow_eval_native_runtime_split",
      workflowId: "runtime-session-communication-native-runtime-split",
      passed: true
    });
    // Known issue #80: the workflow eval file is release evidence (--workflow-eval-result), so it records a digest.
    expect(verifyOmegaEvidenceIntegrity(JSON.parse(await readFile(workflowEvalPath, "utf8"))).state).toBe("verified");

    await writeFile(specPath, `${JSON.stringify({
      id: "agent_runtime_session_split_release",
      name: "Runtime Session Split Release Agent",
      instructions: "Ship with runtime-session communication proof.",
      model: "echo",
      sandbox: { mode: "none" }
    }, null, 2)}\n`, "utf8");
    const created = await runReleaseCommand([
      "create",
      "--spec",
      specPath,
      "--store",
      releaseStore,
      "--prompt-store",
      promptStore,
      "--policy",
      "development",
      "--runtime-session-communication-eval",
      proofPath,
      "--json"
    ]);
    expect(created.release.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_eval_workflow_eval_native_runtime_split",
        kind: "workflow_eval_suite",
        passed: true,
        metadata: expect.objectContaining({
          protocol: "omega-runtime-session-communication-eval/v0",
          sessionId: "native-runtime-split"
        })
      })
    ]));
  });

  it("creates orchestration plans for native runtime sessions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-session-orchestration-plan-cli-"));
    const responsePath = path.join(tmp, "response.json");
    const planPath = path.join(tmp, ".omega", "agent-orchestration.plan.json");
    const harness = createRuntimeSessionHarness(() => ({
      plan: {
        protocol: "omega-agent-orchestration-plan/v0",
        planId: "agent-orchestration-cli",
        workItems: [{ id: "runtime-session-review" }]
      },
      summary: {
        planId: "agent-orchestration-cli",
        workItems: 1
      }
    }));

    try {
      const code = await runtimeSessionCommand([
        "orchestration-plan",
        "native runtime cli",
        "--server",
        "http://omega.test/",
        "--objective",
        "Coordinate runtime evidence.",
        "--expected-evidence-ref",
        "evidence:runtime-review",
        "--metadata-json",
        "{\"source\":\"cli-plan-test\"}",
        "--out",
        responsePath,
        "--plan-out",
        planPath,
        "--json"
      ], harness.io);

      expect(code).toBe(0);
      expect(harness.outputJson()).toMatchObject({
        plan: {
          protocol: "omega-agent-orchestration-plan/v0",
          planId: "agent-orchestration-cli"
        }
      });
      expect(JSON.parse(await readFile(responsePath, "utf8"))).toMatchObject({
        plan: {
          planId: "agent-orchestration-cli"
        }
      });
      expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
        protocol: "omega-agent-orchestration-plan/v0",
        planId: "agent-orchestration-cli"
      });
      expect(harness.requests).toEqual([
        {
          url: "http://omega.test/runtime-sessions/native%20runtime%20cli/orchestration-plan",
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: {
            objective: "Coordinate runtime evidence.",
            expectedEvidenceRefs: ["evidence:runtime-review"],
            metadata: {
              source: "cli-plan-test"
            }
          }
        }
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("creates orchestration receipts and fails check on blocked receipts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-session-orchestration-receipt-cli-"));
    const planPath = path.join(tmp, ".omega", "agent-orchestration.plan.json");
    const receiptPath = path.join(tmp, ".omega", "agent-orchestration.receipt.json");
    const harness = createRuntimeSessionHarness(() => ({
      plan: {
        protocol: "omega-agent-orchestration-plan/v0",
        planId: "agent-orchestration-cli"
      },
      receipt: {
        protocol: "omega-agent-orchestration-receipt/v0",
        receiptId: "agent-orchestration-receipt-cli",
        status: "blocked"
      },
      summary: {
        nextActions: ["blocker:merge_missing:runtime-session-review"]
      }
    }));

    try {
      const code = await runtimeSessionCommand([
        "orchestration-receipt",
        "native-runtime-empty",
        "--server",
        "http://omega.test",
        "--plan-json",
        "{\"protocol\":\"omega-agent-orchestration-plan/v0\",\"planId\":\"agent-orchestration-cli\"}",
        "--progress-json",
        "{\"workItemId\":\"runtime-session-review\",\"status\":\"merged\",\"evidenceRefs\":[\"evidence:runtime-review\"]}",
        "--evidence-ref",
        "evidence:runtime-review",
        "--plan-out",
        planPath,
        "--receipt-out",
        receiptPath,
        "--check",
        "--json"
      ], harness.io);

      expect(code).toBe(1);
      expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
        protocol: "omega-agent-orchestration-plan/v0",
        planId: "agent-orchestration-cli"
      });
      expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
        protocol: "omega-agent-orchestration-receipt/v0",
        receiptId: "agent-orchestration-receipt-cli",
        status: "blocked"
      });
      expect(harness.requests).toEqual([
        {
          url: "http://omega.test/runtime-sessions/native-runtime-empty/orchestration-receipt",
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: {
            plan: {
              protocol: "omega-agent-orchestration-plan/v0",
              planId: "agent-orchestration-cli"
            },
            progress: {
              workItemId: "runtime-session-review",
              status: "merged",
              evidenceRefs: ["evidence:runtime-review"]
            },
            evidenceRefs: ["evidence:runtime-review"]
          }
        }
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function createRuntimeSessionHarness(responseForRequest: (request: CapturedRuntimeSessionRequest) => unknown): {
  readonly io: RuntimeSessionCommandIo;
  readonly requests: CapturedRuntimeSessionRequest[];
  readonly outputJson: () => any;
} {
  const chunks: string[] = [];
  const requests: CapturedRuntimeSessionRequest[] = [];
  const io: RuntimeSessionCommandIo = {
    stdout: {
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      }
    },
    fetch: async (input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
      const request = {
        url: String(input),
        method: init?.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {})
      };
      requests.push(request);
      return new Response(JSON.stringify(responseForRequest(request)), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  };
  return {
    io,
    requests,
    outputJson: () => JSON.parse(chunks.join("")) as any
  };
}

async function runReleaseCommand(args: string[]): Promise<any> {
  const chunks: string[] = [];
  const io: ReleaseCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    },
    stdin: emptyStdin()
  };
  await releaseCommand(args, io);
  return JSON.parse(chunks.join("")) as any;
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed for these command-path tests.
}
