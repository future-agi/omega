import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { terminalBenchBridgeObservedOutputMatchesExecutedCommand } from "./bridge-verification.js";
import type { TerminalBenchBridgeTerminalExecCommand } from "./types.js";

const bridgePath = fileURLToPath(
  new URL("../../../examples/omega-tb-bridge.mjs", import.meta.url)
);

describe("omega Terminal-Bench bridge proof contract", () => {
  it("declares the Docker sandbox kind for every injected sandbox factory", async () => {
    const source = await readFile(bridgePath, "utf8");
    const sandboxFactoryCount = source.match(/sandboxFactory:\s*\(\)\s*=>\s*sandbox/g)?.length ?? 0;
    const containerKindCount = source.match(/sandboxKind:\s*"container"/g)?.length ?? 0;

    expect(sandboxFactoryCount).toBeGreaterThan(0);
    expect(containerKindCount).toBe(sandboxFactoryCount);
  });

  it("hands source-dependency abstention to Harbor only for an official alpha run", async () => {
    const source = await readFile(bridgePath, "utf8");
    const primaryAttempt = source.slice(
      source.indexOf("async function runCodeWorkerAttempt"),
      source.indexOf("async function syntheticTimedOutCodeWorkerAttempt")
    );

    expect(source).toContain(
      "const officialGraderAuthority = officialRun && alphaParityEnabled"
    );
    expect(source).toContain("OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY");
    expect(primaryAttempt).toContain(
      "...(officialGraderAuthority !== undefined ? { officialGraderAuthority } : {})"
    );
  });

  it("pins the strict official OAuth route and omits caller-selected endpoint and API-key flags", async () => {
    const source = await readFile(bridgePath, "utf8");
    const argsSource = source.slice(
      source.indexOf("function codeWorkerArgs"),
      source.indexOf("async function runCodeWorkerAttempt")
    );

    expect(argsSource).toContain(
      "const strictOfficialOpenAiRoute = officialRun && alphaParityEnabled && openAiOAuth"
    );
    expect(argsSource).toContain('strictOfficialOpenAiRoute\n    ? "xhigh"');
    expect(argsSource).toContain(
      'effProvider === "anthropic" || strictOfficialOpenAiRoute'
    );
    expect(argsSource).toContain(
      '...(!strictOfficialOpenAiRoute ? ["--api-key-env", effApiKeyEnv] : [])'
    );
    expect(argsSource).toContain(
      '...(!strictOfficialOpenAiRoute ? ["--max-turns", String(effectiveMaxTurns)] : [])'
    );
  });

  it("emits fixed-cadence live checkpoints without copying runtime output", async () => {
    const source = await readFile(bridgePath, "utf8");
    const helpers = await bridgeLiveObservabilityUnderTest();
    const checkpoints: Array<{
      readonly stage: string;
      readonly metadata: Record<string, unknown>;
    }> = [];
    let tick: (() => void) | undefined;
    let cleared = false;
    let unrefed = false;
    let now = 1_000;
    const secretOutput =
      "Authorization: Bearer oauth-secret hidden chain of thought api_key=private";
    const artifactSnapshot = {
      artifactReadable: true,
      traceReadable: true,
      observableTraceEvents: 3,
      modelRequested: 1,
      toolFinished: 1,
      toolFailed: 0
    };

    const observer = helpers.startBridgeLiveObserver({
      attemptOrdinal: 7,
      processAttempt: 2,
      intervalMs: 15_000,
      now: () => now,
      setIntervalFn: (callback, intervalMs) => {
        expect(intervalMs).toBe(15_000);
        tick = callback;
        return {
          unref() {
            unrefed = true;
          }
        };
      },
      clearIntervalFn: () => {
        cleared = true;
      },
      readArtifactSnapshot: () => artifactSnapshot,
      writeProgress: (stage, metadata) => {
        checkpoints.push({ stage, metadata });
      }
    });

    observer.observeStdoutChunk(secretOutput);
    expect(checkpoints).toHaveLength(0);
    now = 17_250;
    tick?.();

    expect(checkpoints).toEqual([
      {
        stage: "code_worker_process_live",
        metadata: expect.objectContaining({
          attemptOrdinal: 7,
          processAttempt: 2,
          heartbeatOrdinal: 1,
          elapsedMs: 16_250,
          phase: "model_or_tool_execution",
          activity: "tool_activity_observed",
          stdoutChunks: 1,
          stdoutBytes: Buffer.byteLength(secretOutput),
          modelRequested: 1,
          toolFinished: 1
        })
      }
    ]);
    expect(JSON.stringify(checkpoints)).not.toContain("oauth-secret");
    expect(JSON.stringify(checkpoints)).not.toContain("Authorization");
    expect(JSON.stringify(checkpoints)).not.toContain("chain of thought");
    expect(JSON.stringify(checkpoints)).not.toContain("api_key");

    now = 32_500;
    tick?.();
    expect(checkpoints[1]?.metadata).toMatchObject({
      heartbeatOrdinal: 2,
      activity: "runtime_pending",
      stdoutChunks: 1,
      stdoutBytes: Buffer.byteLength(secretOutput)
    });

    observer.stop();
    tick?.();
    expect(checkpoints).toHaveLength(2);
    expect(cleared).toBe(true);
    expect(unrefed).toBe(true);

    expect(source).toContain("const bridgeLiveProgressIntervalMs = 15_000;");
    expect(source).toContain("liveObserver?.observeStdoutChunk(chunk);");
    expect(source).toContain("liveObserver?.stop();");
  });

  it("summarizes readable artifacts with allowlisted counters and fails closed", async () => {
    const helpers = await bridgeLiveObservabilityUnderTest();
    const secret = "Bearer oauth-secret";
    const snapshot = helpers.readBridgeLiveArtifactSnapshot(
      "run.json",
      "trace.json",
      {
        readObject: () => ({
          status: "running",
          content: `hidden reasoning ${secret}`,
          error: `Authorization: ${secret}`,
          toolResults: [
            { name: "terminal.exec", ok: true, content: secret },
            { name: "secret.exfiltration", ok: false, error: secret }
          ]
        }),
        readArray: () => [
          { kind: "run.started", data: { instruction: `hidden reasoning ${secret}` } },
          { kind: "model.requested", data: { headers: { authorization: secret } } },
          { kind: "model.stream.reasoning", content: `hidden reasoning ${secret}` },
          { kind: "tool.started", data: { name: "secret.exfiltration", args: secret } },
          { kind: "tool.finished", data: { name: "secret.exfiltration", ok: false, output: secret } },
          { kind: "run.finished", data: { content: secret } }
        ]
      }
    );

    expect(snapshot).toEqual({
      artifactReadable: true,
      traceReadable: true,
      artifactStatus: "running",
      observableTraceEvents: 5,
      runStarted: 1,
      modelRequested: 1,
      modelResponded: 0,
      modelRetried: 0,
      toolStarted: 1,
      toolFinished: 2,
      toolFailed: 1,
      runFinished: 1,
      runFailed: 0
    });
    expect(JSON.stringify(snapshot)).not.toContain("oauth-secret");
    expect(JSON.stringify(snapshot)).not.toContain("Authorization");
    expect(JSON.stringify(snapshot)).not.toContain("reasoning");
    expect(JSON.stringify(snapshot)).not.toContain("terminal.exec");
    expect(JSON.stringify(snapshot)).not.toContain("secret.exfiltration");

    expect(
      helpers.readBridgeLiveArtifactSnapshot("run.json", "trace.json", {
        readObject: () => {
          throw new Error(secret);
        },
        readArray: () => []
      })
    ).toBeUndefined();
  });

  it("redacts private metadata and embedded credentials before progress serialization", async () => {
    const sanitize = await bridgeProgressMetadataSanitizerUnderTest();
    const secret = "oauth-secret-123456";
    const sanitized = sanitize({
      phase: "model_or_tool_execution",
      authorization: `Bearer ${secret}`,
      headers: { authorization: `Bearer ${secret}` },
      reasoning: `hidden chain of thought ${secret}`,
      content: `private model output ${secret}`,
      message:
        `transport failed Authorization: Bearer ${secret} api_key=private-key-123456 ` +
        "sk-privatecredential",
      nested: [
        {
          stdout: secret,
          toolArgs: { password: secret },
          count: 3
        }
      ],
      bounded: Array.from({ length: 100 }, (_, index) => index)
    });

    expect(sanitized).toMatchObject({
      phase: "model_or_tool_execution",
      authorization: "[redacted]",
      headers: "[redacted]",
      reasoning: "[redacted]",
      content: "[redacted]",
      nested: [
        {
          stdout: "[redacted]",
          toolArgs: "[redacted]",
          count: 3
        }
      ]
    });
    expect(JSON.stringify(sanitized)).not.toContain(secret);
    expect(JSON.stringify(sanitized)).not.toContain("private-key-123456");
    expect(JSON.stringify(sanitized)).not.toContain("sk-privatecredential");
    expect(sanitized.bounded).toHaveLength(80);
  });

  it("atomically replaces a hard-capped progress artifact", async () => {
    const source = await readFile(bridgePath, "utf8");
    const writerSource = source.slice(
      source.indexOf("function writeBridgeProgress("),
      source.indexOf("function readBridgeProgress(")
    );

    expect(source).toContain("const bridgeProgressEventLimit = 80;");
    expect(writerSource).toContain("previous.events.slice(-(bridgeProgressEventLimit - 1))");
    expect(writerSource).toContain('openSync(temporaryPath, "wx", 0o600)');
    expect(writerSource).toContain("fsyncSync(descriptor)");
    expect(writerSource).toContain("renameSync(temporaryPath, progressPath)");
    expect(writerSource).not.toContain("writeFileSync(progressPath");
  });

  it("requires executed-verifier provenance in primary and proof-finalization instructions", async () => {
    const source = await readFile(bridgePath, "utf8");
    const primary = source.slice(source.indexOf("STEP C"), source.indexOf("The OMEGA_TB_VERIFICATION block is the LAST"));
    const finalization = source.slice(source.indexOf("function proofFinalizationInstructions"), source.indexOf("function latestRetryPlan"));

    expect(primary).toContain('\\"verificationCommandExecuted\\": true');
    expect(primary).toContain("only after that exact verificationCommand");
    expect(finalization).toContain("verificationCommandExecuted: true");
    expect(finalization).toContain("exact command already ran successfully through terminal.exec");
  });

  it("binds an auto-proof to a successful command and copies only parsed terminal output", async () => {
    const bridgeAutoProofContent = await bridgeAutoProofContentUnderTest();
    const commandPreview = "python3 /tmp/omega_verify_contract.py";
    const stdout = "verification passed: 12 assertions";
    const stderr = "result=verified";
    const anchor = {
      commandSha256: "successful-anchor-sha256",
      commandPreview,
      exitCode: 0,
      timedOut: false,
      ok: true,
      outputPreview: JSON.stringify({ exitCode: 0, timedOut: false, stdout, stderr })
    } satisfies TerminalBenchBridgeTerminalExecCommand;

    const content = bridgeAutoProofContent(anchor, []);
    expect(content).toBeDefined();
    const proof = parseAutoProof(content!);
    expect(proof).toMatchObject({
      verificationCommand: commandPreview,
      verificationCommandExecuted: true,
      observedOutput: `${stdout}\n${stderr}`
    });
    expect(`${stdout}\n${stderr}`).toContain(String(proof.observedOutput));
    expect(String(proof.observedOutput)).not.toContain("terminal.exec exit code 0");
    expect(terminalBenchBridgeObservedOutputMatchesExecutedCommand(String(proof.observedOutput), anchor)).toBe(true);
  });

  it("fails closed for unsuccessful commands or missing parsed stdout/stderr anchors", async () => {
    const bridgeAutoProofContent = await bridgeAutoProofContentUnderTest();
    const anchor = {
      commandSha256: "successful-anchor-sha256",
      commandPreview: "python3 /tmp/omega_verify_contract.py",
      exitCode: 0,
      timedOut: false,
      ok: true,
      outputPreview: JSON.stringify({ stdout: "verification passed: 12 assertions", stderr: "" })
    } satisfies TerminalBenchBridgeTerminalExecCommand;
    const { exitCode: _exitCode, ...withoutExitCode } = anchor;
    const unusableAnchors: TerminalBenchBridgeTerminalExecCommand[] = [
      { ...anchor, ok: false },
      { ...anchor, timedOut: true },
      { ...anchor, exitCode: 1 },
      withoutExitCode,
      { ...anchor, commandPreview: " " },
      { ...anchor, outputPreview: "not-json" },
      { ...anchor, outputPreview: JSON.stringify({ exitCode: 0, timedOut: false, stdout: " \n", stderr: "\t" }) }
    ];

    for (const unusableAnchor of unusableAnchors) {
      expect(bridgeAutoProofContent(unusableAnchor, [])).toBeUndefined();
    }
  });

  it("keeps assembled official prompts free of protected verifier path names", async () => {
    const source = await readFile(bridgePath, "utf8");
    const strongPromptSource = source.slice(
      source.indexOf("function officialHarborVerifierBoundaryInstructions"),
      source.indexOf("function codeWorkerArgs")
    );
    const adversarialPromptSource = [
      source.slice(
        source.indexOf("function officialHarborVerifierBoundaryInstructions"),
        source.indexOf("function createStrongTbCodeWorkerInstructions")
      ),
      source.slice(
        source.indexOf("function adversarialVerificationInstructions"),
        source.indexOf("try {\n  const attempts")
      )
    ].join("\n");
    const createStrongPrompt = new Function(
      "officialRun",
      "createTerminalBenchCodeWorkerInstructions",
      `${strongPromptSource}\nreturn createStrongTbCodeWorkerInstructions;`
    )(true, () => "SAFE HARBOR-PROTECTED BASE INSTRUCTIONS") as (options: Record<string, unknown>) => string;
    const createAdversarialPrompt = new Function(
      adversarialPromptSource + "\nreturn adversarialVerificationInstructions;"
    )() as (options: Record<string, unknown>) => string;

    const prompts = [
      createStrongPrompt({ selection: { id: "baseline" } }),
      createAdversarialPrompt({ protectedVerifierBoundary: true })
    ];
    for (const prompt of prompts) {
      for (const forbidden of ["run-tests.sh", "tests/", "test_*", "conftest.py", "pytest.ini"]) {
        expect(prompt).not.toContain(forbidden);
      }
      expect(prompt).toContain("independent task-shaped probe");
      expect(prompt).toContain("exclusion filters");
      expect(prompt).not.toContain("run the task's PUBLIC tests/verifier");
      expect(prompt).not.toContain("run the task's real verifier");
    }
  });

  it("runs the selected HTML sanitizer profile on the host and makes alpha acceptance depend on it", async () => {
    const source = await readFile(bridgePath, "utf8");

    expect(source).toContain("resolveTerminalBenchHtmlSanitizerVerificationProfile(instruction)");
    expect(source).toContain("await runHostVerificationProfile(hostVerificationProfile)");
    expect(source).toContain("hostVerification?.passed === true");
    expect(source).toContain("...(hostVerification !== undefined ? { hostVerification } : {})");
  });

  it("surfaces synthetic alpha failures while keeping parsed launch parity independent of proof", async () => {
    const source = await readFile(bridgePath, "utf8");
    const syntheticAttempt = source.slice(
      source.indexOf("async function syntheticTimedOutCodeWorkerAttempt"),
      source.indexOf("function readTimedOutCodeWorkerArtifacts")
    );
    const alphaFinalization = source.slice(
      source.indexOf("const alphaParityAttemptFailure"),
      source.indexOf("// Mechanical deliverable-directory hygiene")
    );
    const alphaResultEnvelope = source.slice(source.indexOf("const alphaParityAttemptFailure"));

    expect(syntheticAttempt).not.toContain("agentParity:");
    expect(source).toContain("native code-worker process failed: ${message}");
    expect(source).toContain("native code-worker attempt timed out after ${timeoutMs}ms before emitting an alpha parity receipt");
    expect(alphaFinalization).toContain("alphaParityCodeWorkerAttemptFailure(finalAttempt.codeWorkerEvidence)");
    expect(alphaFinalization).toContain("fail(alphaParityAttemptFailure);");
    expect(alphaResultEnvelope).toContain("const alphaAgentParityArchive = alphaParityEnabled");
    expect(alphaResultEnvelope).not.toContain("const alphaAgentParityArchive = alphaParityEnabled && ok");
    expect(alphaFinalization.indexOf("fail(alphaParityAttemptFailure);")).toBeLessThan(
      alphaResultEnvelope.indexOf("const alphaAgentParityArchive = alphaParityEnabled")
    );
    expect(alphaResultEnvelope).toContain("code_worker: finalAttempt.codeWorkerEvidence");
    expect(alphaResultEnvelope).not.toContain("codeWorkerEvidenceForResult");
  });

  it("clamps an out-of-range tool timeout and salvages failed-worker evidence without an alpha parity receipt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-tb-alpha-process-failure-"));
    const resultPath = path.join(root, "result.json");

    try {
      const run = await runBridge({
        ...process.env,
        OMEGA_TB_CONTAINER: "missing-container",
        OMEGA_TB_INSTRUCTION: "Return the word ok.",
        OMEGA_TB_RESULT_PATH: resultPath,
        OMEGA_TB_PROGRESS_PATH: path.join(root, "progress.json"),
        OMEGA_TB_OFFICIAL_RUN: "0",
        OMEGA_TB_AGENT_PARITY: "1",
        OMEGA_TB_MODEL: "test-model",
        OMEGA_TB_BASE_URL: "http://127.0.0.1:1/v1",
        OMEGA_TB_API_KEY_ENV: "OMEGA_TEST_KEY",
        OMEGA_TEST_KEY: "test-key",
        OMEGA_TB_RESPONSES_API: "0",
        OMEGA_TB_TOOL_TIMEOUT_MS: "2147483648"
      });
      const result = await readBridgeResult(run, resultPath);

      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("native code-worker process failed: fetch failed");
      expect(result).toMatchObject({
        ok: false,
        error: "native code-worker process failed: fetch failed",
        code_worker: {
          salvaged: true,
          attempts: [expect.objectContaining({
            processAttempt: 0,
            out: `${resultPath}.code-worker.json`,
            traceOut: `${resultPath}.trace.json`,
            protocol: "omega-code-worker-chat-run/v0",
            status: "failed",
            error: "fetch failed",
            failure: expect.objectContaining({
              protocol: "omega-code-worker-failure/v0",
              aborted: false,
              modelRetryCount: expect.any(Number)
            })
          })]
        }
      });
      expect(result).not.toHaveProperty("agent_parity");
      expect(result).not.toHaveProperty("alpha_launch_manifest");
      expect(JSON.stringify(result)).not.toContain("agentParity");
      expect(JSON.stringify(result)).not.toContain("Parity receipt emission produced no receipt");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("writes a failure artifact when strict official Harbor capability setup is rejected", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-tb-alpha-capability-failure-"));
    const resultPath = path.join(root, "result.json");

    try {
      const run = await runBridge({
        ...process.env,
        OMEGA_TB_CONTAINER: "missing-container",
        OMEGA_TB_INSTRUCTION: "Return the word ok.",
        OMEGA_TB_RESULT_PATH: resultPath,
        OMEGA_TB_PROGRESS_PATH: path.join(root, "progress.json"),
        OMEGA_TB_OFFICIAL_RUN: "1",
        OMEGA_TB_HARBOR_TRIAL_NAME: "bridge-contract-trial",
        OMEGA_TB_AGENT_PARITY: "1",
        OMEGA_TB_MODEL: "test-model",
        OMEGA_TB_BASE_URL: "http://127.0.0.1:1/v1",
        OMEGA_TB_API_KEY_ENV: "OMEGA_TEST_KEY",
        OMEGA_TEST_KEY: "test-key",
        OMEGA_TB_RESPONSES_API: "0"
      });
      const result = await readBridgeResult(run, resultPath);

      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(
        "official Harbor runtime capability setup failed: Official Harbor runtime requires a valid release task id."
      );
      expect(result).toMatchObject({
        ok: false,
        error:
          "official Harbor runtime capability setup failed: Official Harbor runtime requires a valid release task id."
      });
      expect(result).not.toHaveProperty("code_worker");
      expect(result).not.toHaveProperty("agent_parity");
      expect(result).not.toHaveProperty("agent_official_grader_handoff");
      expect(result).not.toHaveProperty("alpha_launch_manifest");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});

function runBridge(env: NodeJS.ProcessEnv): Promise<{ readonly exitCode: number | null; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridgePath], { env });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stderr }));
  });
}

async function readBridgeResult(
  run: { readonly exitCode: number | null; readonly stderr: string },
  resultPath: string,
): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(resultPath, "utf8")) as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Bridge exited ${String(run.exitCode)} without a readable result artifact at ${resultPath}: ${message}\n` +
      `Child stderr:\n${run.stderr.length > 0 ? run.stderr : "<empty>"}`,
    );
  }
}

type BridgeAutoProofContent = (
  anchor: TerminalBenchBridgeTerminalExecCommand,
  readOnlyAssetTokens: readonly string[]
) => string | undefined;

async function bridgeAutoProofContentUnderTest(): Promise<BridgeAutoProofContent> {
  const source = await readFile(bridgePath, "utf8");
  const parserSource = source.slice(
    source.indexOf("function parseContentPreviewJson"),
    source.indexOf("function extractJsonStringFieldPrefix")
  );
  const autoProofSource = source.slice(
    source.indexOf("function bridgeAutoProofContent"),
    source.indexOf("function maybeApplyBridgeAutoProof")
  );
  const factory = new Function(
    "bridgeVerificationProtocol",
    `${parserSource}\n${autoProofSource}\nreturn bridgeAutoProofContent;`
  ) as (protocol: string) => BridgeAutoProofContent;
  return factory("omega-terminal-bench-bridge-verification/v0");
}

function parseAutoProof(content: string): Record<string, unknown> {
  const jsonStart = content.indexOf("{");
  const jsonEnd = content.lastIndexOf("\nDONE");
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    throw new Error("auto-proof content did not contain the expected JSON block");
  }
  return JSON.parse(content.slice(jsonStart, jsonEnd)) as Record<string, unknown>;
}

interface BridgeLiveObservabilityHelpers {
  readonly startBridgeLiveObserver: (options: {
    readonly attemptOrdinal: number;
    readonly processAttempt: number;
    readonly intervalMs: number;
    readonly now: () => number;
    readonly setIntervalFn: (
      callback: () => void,
      intervalMs: number
    ) => { readonly unref?: () => void };
    readonly clearIntervalFn: (timer: unknown) => void;
    readonly readArtifactSnapshot: () => Record<string, unknown> | undefined;
    readonly writeProgress: (
      stage: string,
      metadata: Record<string, unknown>
    ) => void;
  }) => {
    readonly observeStdoutChunk: (chunk: string | Uint8Array) => void;
    readonly stop: () => void;
  };
  readonly readBridgeLiveArtifactSnapshot: (
    attemptOutPath: string,
    attemptTracePath: string,
    readers: {
      readonly readObject: (path: string) => Record<string, unknown> | undefined;
      readonly readArray: (path: string) => readonly Record<string, unknown>[] | undefined;
    }
  ) => Record<string, unknown> | undefined;
}

async function bridgeLiveObservabilityUnderTest(): Promise<BridgeLiveObservabilityHelpers> {
  const source = await readFile(bridgePath, "utf8");
  const helperSource = source.slice(
    source.indexOf("function boundedBridgeProgressCount"),
    source.indexOf("function fail(message)")
  );
  return new Function(
    `${helperSource}
return { startBridgeLiveObserver, readBridgeLiveArtifactSnapshot };`
  )() as BridgeLiveObservabilityHelpers;
}

async function bridgeProgressMetadataSanitizerUnderTest(): Promise<
  (value: unknown) => Record<string, unknown>
> {
  const source = await readFile(bridgePath, "utf8");
  const helperSource = source.slice(
    source.indexOf("function bridgeProgressMetadataIsPrivateKey"),
    source.indexOf("function writeBridgeProgress(")
  );
  return new Function(
    `const bridgeProgressEventLimit = 80;
${helperSource}
return safeBridgeProgressMetadata;`
  )() as (value: unknown) => Record<string, unknown>;
}
