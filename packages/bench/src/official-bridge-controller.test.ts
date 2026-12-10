import { describe, expect, it } from "vitest";
import {
  OMEGA_TERMINAL_BENCH_OFFICIAL_BRIDGE_CONTROLLER_PLAN_PROTOCOL,
  createTerminalBenchOfficialBridgeControllerPlan,
  terminalBenchBridgeVerificationCommandSha256,
  type TerminalBenchBridgeTerminalExecCommand,
  type TerminalBenchBridgeVerificationSummary
} from "./index.js";

describe("Terminal-Bench official bridge controller", () => {
  it("does not retry attempts that already pass verification", () => {
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: {
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "passed",
        passed: true,
        missingFields: [],
        verificationCommand: "python -m pytest -q"
      },
      terminalExecCommands: [
        terminalCommand("python -m pytest -q", { ok: true, exitCode: 0 })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      shouldRetry: false,
      phase: "stop",
      stoppedReason: "verification passed"
    });
    expect(plan.nextAttemptOrdinal).toBeUndefined();
  });

  it("retries failed verifier commands as behavior repair, not proof formatting", () => {
    const command = "python -m pytest -q";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandExecuted"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: verificationCommandExecuted"
      }),
      terminalExecCommands: [
        terminalCommand(command, { ok: false, exitCode: 1 })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_BRIDGE_CONTROLLER_PLAN_PROTOCOL,
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "implement",
      focus: "semantic-verifier-failure",
      evidence: {
        terminalCommandCount: 1,
        failedVerifierCommand: {
          commandPreview: command,
          exitCode: 1,
          ok: false
        }
      }
    });
    expect(plan.instructionAddendum).toContain("behavior repair");
    expect(plan.instructionAddendum).toContain("not a JSON proof-format issue");
  });

  it("does not treat successful asset-existence probes as semantic verifier failures", () => {
    const command = "bash -lc \"test -d c4_sample && (echo 'c4_sample exists'; find c4_sample -maxdepth 2 -type f | head -n 5; wc -l <(find c4_sample -type f)) || echo 'c4_sample missing'\"";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: JSON.stringify({
            commandPreview: command,
            exitCode: 0,
            timedOut: false,
            stdout: [
              "c4_sample exists",
              "c4_sample/c4-mini-01736-of-10000.jsonl",
              "c4_sample/c4-mini-08111-of-10000.jsonl",
              "9898 /dev/fd/63"
            ].join("\n"),
            stderr: ""
          })
        })
      ],
      expectedAssetTokens: ["c4-mini-01736-of-10000.jsonl"],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "verify",
      focus: "verification",
      evidence: {
        assetBackedCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true
        }
      }
    });
    expect(plan.instructionAddendum).toContain("Run a task-shaped verifier or probe");
    expect(plan.instructionAddendum).not.toContain("verifier output reported failed checks");
  });

  it("continues future-intent attempts by requiring concrete execution", () => {
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "futureIntentFinalAnswer"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
      }),
      terminalExecCommands: [
        terminalCommand("ls -la", { ok: true, exitCode: 0 })
      ],
      attemptOrdinal: 1,
      maxRetries: 3,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 2,
      phase: "verify",
      focus: "future-intent",
      repairReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
    });
    expect(plan.instructionAddendum).toContain("Execute the promised inspect/edit/run step now");
  });

  it("routes future-intent after a failed terminal command to implementation repair with output", () => {
    const command = "/app/a.out gpt2-124M.ckpt vocab.bpe prompt";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason",
          "futureIntentFinalAnswer"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 1,
          outputPreview: "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"Error reading token 1057\\n\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "semantic-verifier-failure",
      evidence: {
        lastCommand: {
          commandPreview: command,
          exitCode: 1,
          ok: true,
          outputPreview: expect.stringContaining("Error reading token 1057")
        }
      }
    });
    expect(plan.instructionAddendum).toContain("Treat this as a behavior repair");
    expect(plan.instructionAddendum).toContain("generated-executable verifier commands");
    expect(plan.instructionAddendum).toContain("terminal.exec ok=true only means the command wrapper ran");
    expect(plan.instructionAddendum).toContain("exitCode other than 0 or timedOut=true as failed shell execution");
    expect(plan.instructionAddendum).toContain("Error reading token 1057");
  });

  it("routes explicit task-constraint violations to implementation repair", () => {
    const command = "bash -lc 'stat -c %s /app/gpt2.c && /app/a.out'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["taskConstraintViolation"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: taskConstraintViolation"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"6715\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "task-constraint"
    });
    expect(plan.instructionAddendum).toContain("explicit task constraint");
    expect(plan.instructionAddendum).toContain("source size");
    expect(plan.instructionAddendum).toContain("printing an over-limit size");
  });

  it("prioritizes task-constraint repair when generated-stub signals are also present", () => {
    const command = "bash -lc 'stat -c %s /app/gpt2.c && /app/a.out'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["generatedArtifactAdmitsStub", "taskConstraintViolation"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: generatedArtifactAdmitsStub, taskConstraintViolation",
        generatedArtifactStubSignals: [
          {
            path: "/app/gpt2.c",
            contentSha256: "a".repeat(64),
            reason: "generated artifact appears to use fixed-zero or fake model values"
          }
        ]
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"8505\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "task-constraint"
    });
    expect(plan.instructionAddendum).toContain("explicit task constraint");
  });

  it("tells last-command retries to rebuild malformed shell or Python verifier commands", () => {
    const command = "bash -lc \"python3 - << 'PY'\nprint('unterminated'\nPY\"";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 1,
          outputPreview: "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"warning: here-document delimited by end-of-file\\nSyntaxError: '(' was never closed\\n\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "last-command-failure"
    });
    expect(plan.instructionAddendum).toContain("here-document");
    expect(plan.instructionAddendum).toContain("SyntaxError");
    expect(plan.instructionAddendum).toContain("do not rerun the same malformed command shape");
    expect(plan.instructionAddendum).toContain("/tmp/omega_verify.py");
    expect(plan.instructionAddendum).toContain("python3 /tmp/omega_verify.py");
    expect(plan.instructionAddendum).toContain("gcc -O3 -o /app/a.out /app/gpt2.c -lm");
  });

  it("routes dependency interpreter mismatches before generic proof formatting", () => {
    const failedVerifier = "pytest --maxfail=1 --disable-warnings -q /app/test_headless_terminal.py";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(failedVerifier, {
          ok: true,
          exitCode: 1,
          outputPreview: "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"F\\nModuleNotFoundError: No module named 'pexpect'\\n\",\"stderr\":\"\"}"
        }),
        terminalCommand("pip install pexpect", {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Requirement already satisfied: pexpect in /usr/local/lib/python3.13/site-packages (4.9.0)\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "dependency-interpreter-mismatch",
      evidence: {
        lastCommand: {
          commandPreview: failedVerifier,
          exitCode: 1,
          ok: true,
          outputPreview: expect.stringContaining("ModuleNotFoundError")
        }
      }
    });
    expect(plan.repairReason).toContain("dependency or interpreter-bound verifier failure");
    expect(plan.instructionAddendum).toContain("same interpreter");
    expect(plan.instructionAddendum).toContain("python -m pip");
    expect(plan.instructionAddendum).toContain("python3 -m pip");
    expect(plan.instructionAddendum).toContain("rerun the exact failed verifier");
    expect(plan.instructionAddendum).toContain("ModuleNotFoundError");
  });

  it("tells dependency retries how to run redirected tmp probes with app imports", () => {
    const failedVerifier = "pytest /tmp/omega_probe_test_headless_terminal.py";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(failedVerifier, {
          ok: true,
          exitCode: 2,
          outputPreview: "{\"exitCode\":2,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"ImportError while importing test module '/tmp/omega_probe_test_headless_terminal.py'.\\nModuleNotFoundError: No module named 'headless_terminal'\\n\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "dependency-interpreter-mismatch"
    });
    expect(plan.instructionAddendum).toContain("/tmp/omega_probe*.py");
    expect(plan.instructionAddendum).toContain("the next terminal command must rerun that probe with PYTHONPATH=/app");
    expect(plan.instructionAddendum).toContain("PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py");
    expect(plan.instructionAddendum).toContain("PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py");
    expect(plan.instructionAddendum).toContain("Do not retry the same /tmp probe without PYTHONPATH=/app");
    expect(plan.instructionAddendum).toContain("ModuleNotFoundError");
  });

  it("routes setup-only proof after dependency failure back to verifier rerun", () => {
    const failedVerifier = "pytest /app";
    const installCommand = "pip install pexpect";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandSetupOnly"],
        verificationCommand: installCommand,
        failureReason: "missing or invalid proof fields: verificationCommandSetupOnly"
      }),
      terminalExecCommands: [
        terminalCommand(failedVerifier, {
          ok: true,
          exitCode: 127,
          outputPreview: "{\"exitCode\":127,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"/tmp/.omega_cmd.sh: line 1: pytest: command not found\\n\"}"
        }),
        terminalCommand(installCommand, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Successfully installed pexpect-4.9.0 ptyprocess-0.7.0\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "implement",
      focus: "dependency-interpreter-mismatch",
      evidence: {
        lastCommand: {
          commandPreview: failedVerifier,
          exitCode: 127,
          ok: true,
          outputPreview: expect.stringContaining("pytest: command not found")
        }
      }
    });
    expect(plan.repairReason).toContain("dependency or interpreter-bound verifier failure");
    expect(plan.instructionAddendum).toContain("rerun the exact failed verifier");
  });

  it("retries setup-only proof as verification when no dependency failure is present", () => {
    const installCommand = "python -m pip install -r requirements.txt";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandSetupOnly"],
        verificationCommand: installCommand,
        failureReason: "missing or invalid proof fields: verificationCommandSetupOnly"
      }),
      terminalExecCommands: [
        terminalCommand(installCommand, { ok: true, exitCode: 0 })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "verify",
      focus: "setup-only-proof",
      repairReason: "missing or invalid proof fields: verificationCommandSetupOnly"
    });
    expect(plan.instructionAddendum).toContain("proof used an install/setup command");
    expect(plan.instructionAddendum).toContain("run the real verifier");
  });

  it("routes no-tests-collected pytest retries to verifier target repair", () => {
    const command = "python3 -m pytest";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 5,
          outputPreview: "{\"exitCode\":5,\"timedOut\":false,\"stdout\":\"collected 0 items\\n\\nno tests ran in 0.00s\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 1,
      maxRetries: 3,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 2,
      phase: "verify",
      focus: "verifier-target-mismatch",
      evidence: {
        lastCommand: {
          commandPreview: command,
          exitCode: 5,
          ok: true,
          outputPreview: expect.stringContaining("collected 0 items")
        }
      }
    });
    expect(plan.repairReason).toContain("selected no tests");
    expect(plan.instructionAddendum).toContain("lost the task target");
    expect(plan.instructionAddendum).toContain("do not run bare pytest");
  });

  it("routes pipe-masked verifier proof to rerun with real exit status", () => {
    const command = "PYTHONPATH=/app pytest -q --tb=short /tmp/omega_probe.py | tee /tmp/test_output.log";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandPipeMasked"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: verificationCommandPipeMasked"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"F\\n=================================== FAILURES ===================================\\nE   AssertionError: assert 'Hello World' in ''\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "verify",
      focus: "pipe-masked-verifier",
      evidence: {
        lastCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("AssertionError")
        }
      }
    });
    expect(plan.instructionAddendum).toContain("hidden the real verifier exit code");
    expect(plan.instructionAddendum).toContain("set -o pipefail");
  });

  it("routes model output-shape proofs to direct semantic text verification", () => {
    const command = "bash -lc 'gcc -O3 -lm gpt2.c -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe \"Hello world\" | wc -c'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandOutputShapeOnly"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: verificationCommandOutputShapeOnly"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"31\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "verify",
      focus: "output-shape-proof",
      evidence: {
        missingFields: ["verificationCommandOutputShapeOnly"],
        successfulVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("31")
        }
      }
    });
    expect(plan.instructionAddendum).toContain("only inspected generated bytes");
    expect(plan.instructionAddendum).toContain("wc -c");
    expect(plan.instructionAddendum).toContain("semantic expected content");
  });

  it("uses a later successful compiled asset verifier instead of stale dependency failures for missing proof fields", () => {
    const staleDependencyCommand = `bash -lc 'python3 - <<"PY"
print("probe")
PY'`;
    const successfulCompiledCommand = "bash -lc 'gcc -O3 gpt2.c -lm -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe \"Hello\" | head -c 120'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(staleDependencyCommand, {
          ok: true,
          exitCode: 127,
          outputPreview: "{\"exitCode\":127,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"python3: command not found\\n\"}"
        }),
        terminalCommand("bash -lc 'stat gpt2-124M.ckpt vocab.bpe'", {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"gpt2-124M.ckpt\\nvocab.bpe\\n\",\"stderr\":\"\"}"
        }),
        terminalCommand(successfulCompiledCommand, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Hello world laugh ĠAccessories Ġbriefings Ġ357\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 2,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: false,
      phase: "proof",
      focus: "proof-format",
      stoppedReason: "retry count exhausted",
      evidence: {
        successfulVerifierCommand: {
          commandPreview: successfulCompiledCommand,
          exitCode: 0,
          ok: true
        }
      }
    });
    expect(plan.repairReason).toContain("missing OMEGA_TB_VERIFICATION JSON proof block");
    expect(plan.repairReason).not.toContain("dependency or interpreter-bound verifier failure");
    expect(plan.instructionAddendum).toContain("Rerun the verifier and produce the exact required JSON fields");
  });

  it("routes failed compiled asset verifier history to behavior repair even after later asset inspection", () => {
    const failedCompiledCommand = "bash -lc \"wc -c gpt2.c; gcc -O3 -lm gpt2.c -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe 'Hello' | head -c 80\"";
    const laterAssetInspection = "bash -lc 'stat /app/vocab.bpe; head -n 5 /app/vocab.bpe; stat /app/gpt2-124M.ckpt; wc -c /app/gpt2-124M.ckpt'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(failedCompiledCommand, {
          ok: true,
          exitCode: 1,
          outputPreview: "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"3746 gpt2.c\\n\",\"stderr\":\"undefined reference to `sqrt'\\nundefined reference to `expf'\\nundefined reference to `tanhf'\\ncollect2: error: ld returned 1 exit status\\n\"}"
        }),
        terminalCommand(laterAssetInspection, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"vocab.bpe\\ngpt2-124M.ckpt\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 1,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "semantic-verifier-failure",
      evidence: {
        failedVerifierCommand: {
          commandPreview: failedCompiledCommand,
          exitCode: 1,
          ok: true
        },
        assetBackedCommand: {
          commandPreview: laterAssetInspection,
          exitCode: 0,
          ok: true
        }
      }
    });
    expect(plan.repairReason).toContain("task-shaped verifier command failed or timed out before proof completion");
    expect(plan.repairReason).toContain("undefined reference");
    expect(plan.instructionAddendum).toContain("verifier command itself failed or timed out");
  });

  it("routes direct generated executable asset timeouts to behavior repair even after later asset inspection", () => {
    const timedOutExecutableCommand = "bash -lc './a.out gpt2-124M.ckpt vocab.bpe \"Hello, my name is\" | head -n 1; echo EXIT:$?'";
    const laterAssetInspection = "bash -lc 'stat /app/vocab.bpe; head -n 5 /app/vocab.bpe; stat /app/gpt2-124M.ckpt; wc -c /app/gpt2-124M.ckpt'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(timedOutExecutableCommand, {
          ok: true,
          exitCode: 0,
          timedOut: true,
          outputPreview: "{\"exitCode\":0,\"timedOut\":true,\"stdout\":\"\",\"stderr\":\"\"}"
        }),
        terminalCommand(laterAssetInspection, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"vocab.bpe\\ngpt2-124M.ckpt\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 1,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "semantic-verifier-failure",
      evidence: {
        failedVerifierCommand: {
          commandPreview: timedOutExecutableCommand,
          exitCode: 0,
          timedOut: true,
          ok: true
        },
        assetBackedCommand: {
          commandPreview: laterAssetInspection,
          exitCode: 0,
          ok: true
        }
      }
    });
    expect(plan.repairReason).toContain("task-shaped verifier command failed or timed out before proof completion");
    expect(plan.repairReason).toContain("timed_out=true");
    expect(plan.instructionAddendum).toContain("pipe to head/tail does not make a timed-out executable successful");
  });

  it("does not treat source reads of local app files as direct executable verifier anchors", () => {
    const command = "bash -lc 'cat /app/gpt2.c | head -n 20'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: [
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"#include <stdio.h>\\n// model checkpoint loader\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "inspect",
      focus: "asset-grounding"
    });
    expect(plan.evidence.successfulVerifierCommand).toBeUndefined();
    expect(plan.evidence.assetBackedCommand).toBeUndefined();
  });

  it("routes exit-zero probes with explicit false checks to semantic repair", () => {
    const command = `bash -lc 'python3 - <<"PY"
from headless_terminal import HeadlessTerminal
term = HeadlessTerminal()
print("HAS_READY: False")
PY'`;
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"HAS_READY: False\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "semantic-verifier-failure",
      evidence: {
        failedVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("HAS_READY: False")
        }
      }
    });
    expect(plan.repairReason).toContain("failed checks despite exit code 0");
    expect(plan.instructionAddendum).toContain("behavior repair");
  });

  it("routes proof-format retries to status and positive mechanism proof", () => {
    const command = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal.py";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["notStubReasonConcrete", "status"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: notStubReasonConcrete, status"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"1 passed in 0.17s\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "proof",
      focus: "proof-format",
      evidence: {
        successfulVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("1 passed")
        }
      }
    });
    expect(plan.instructionAddendum).toContain("status \"verified\"");
    expect(plan.instructionAddendum).toContain("Do not re-explore unless no verifier exists");
    expect(plan.instructionAddendum).toContain("/tmp/omega_verify*.py");
    expect(plan.instructionAddendum).toContain("execute it as the next terminal command");
    expect(plan.instructionAddendum).toContain("positive real-mechanism explanation");
    expect(plan.instructionAddendum).toContain("not a stub");
    expect(plan.instructionAddendum).toContain("Successful verifier proof anchor");
    expect(plan.instructionAddendum).toContain(command);
    expect(plan.instructionAddendum).toContain("1 passed in 0.17s");
  });

  it("uses successful task-shaped Python probes as proof-format anchors", () => {
    const command = `bash -lc 'python - <<"PY"
from headless_terminal import HeadlessTerminal
import re

term = HeadlessTerminal()
term.clear_buffer()
term.send_keystrokes("echo READY_$RANDOM\\n", wait_sec=0.0)
text = term.read_until_quiet(quiet_sec=0.3, max_wait=3.0).decode(errors="replace")
assert re.search(r"READY_\\d+", text)
print("OK ready token")
term.send_keystrokes("cat <<EOF\\nhello world\\nsecond line\\nEOF\\n", wait_sec=0.0)
cat = term.read_until_quiet(quiet_sec=0.3, max_wait=3.0).decode(errors="replace")
assert "hello world" in cat and "second line" in cat
print("OK cat")
term.send_keystrokes("sleep 5\\n", wait_sec=0.0)
term.send_keystrokes("\\x03", wait_sec=0.0)
interrupted = term.read_until_quiet(quiet_sec=0.3, max_wait=3.0).decode(errors="replace")
assert "^C" in interrupted
print("OK ctrl-c")
PY'`;
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"OK ready token\\nOK cat\\nOK ctrl-c\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 1,
      maxRetries: 1,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: false,
      stoppedReason: "retry count exhausted",
      phase: "proof",
      focus: "proof-format",
      evidence: {
        successfulVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("OK ctrl-c")
        }
      }
    });
    expect(plan.instructionAddendum).toContain("Successful verifier proof anchor");
    expect(plan.instructionAddendum).toContain("OK ready token");
  });

  it("routes missing proof without a successful verifier anchor back to verification", () => {
    const command = "python - <<'PY'\nprint('OK')\nPY";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"OK\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "verify",
      focus: "verification"
    });
    expect(plan.evidence.successfulVerifierCommand).toBeUndefined();
    expect(plan.repairReason).toContain("without a successful verifier anchor");
    expect(plan.instructionAddendum).toContain("no accepted successful verifier anchor exists yet");
    expect(plan.instructionAddendum).toContain("Do not emit proof first");
  });

  it("routes proof-admitted stubs back to implementation even after successful commands", () => {
    const command = "bash -lc \"gcc -O3 -lm gpt2.c -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe \\\"Hello world\\\"\"";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["notStubReasonAdmitsStub"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: notStubReasonAdmitsStub"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"commandPreview\":\"bash -lc \\\"gcc -O3 -lm gpt2.c -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe \\\\\\\"Hello world\\\\\\\"\\\"\",\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Hello world laugh ĠAccessories Ġbriefings Ġ357\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "implement",
      focus: "generated-artifact-stub",
      evidence: {
        terminalCommandCount: 1
      }
    });
    expect(plan.evidence.successfulVerifierCommand).toBeUndefined();
    expect(plan.instructionAddendum).toContain("generated code or proof admitted fake");
    expect(plan.instructionAddendum).toContain("GPT-2 checkpoint task rule");
    expect(plan.instructionAddendum).toContain("run GPT-2-style tokenization plus transformer/logit computation");
    expect(plan.instructionAddendum).toContain("Compact GPT-2 repair workflow");
    expect(plan.instructionAddendum).toContain("named embedding/layernorm/attention/MLP tensors");
    expect(plan.instructionAddendum).toContain("transformer-block operation path");
    expect(plan.instructionAddendum).toContain("vocabulary-wide logits");
    expect(plan.instructionAddendum).toContain("autoregressive context growth");
    expect(plan.instructionAddendum).toContain("direct decoded text output for at least two prompts");
    expect(plan.instructionAddendum).toContain("Do not start by writing a smaller placeholder");
    expect(plan.instructionAddendum).toContain("return the concrete failed verifier command/output");
    expect(plan.instructionAddendum).toContain("Do not use checkpoint bytes or floats as a seed");
    expect(plan.instructionAddendum).toContain("FNV/FNV-1a asset hash");
    expect(plan.instructionAddendum).toContain("asset-hash token rotation");
    expect(plan.instructionAddendum).toContain("byte-window sampler");
    expect(plan.instructionAddendum).toContain("byte-level sampler");
    expect(plan.instructionAddendum).toContain("single-matrix dot-product sampler");
    expect(plan.instructionAddendum).toContain("repeated-token output");
    expect(plan.instructionAddendum).toContain("minimal byte-level tokenizer");
    expect(plan.instructionAddendum).toContain("tiny unigram/BPE-frequency heuristic");
    expect(plan.instructionAddendum).toContain("tiny embedding/logit surrogate");
    expect(plan.instructionAddendum).toContain("tiny matrix/bigram-prior surrogate");
    expect(plan.instructionAddendum).toContain("od/xxd/hexdump and wc -c proof");
    expect(plan.instructionAddendum).toContain("wc -c");
    expect(plan.instructionAddendum).toContain("prompt/token hashes");
    expect(plan.instructionAddendum).not.toContain("Successful verifier proof anchor");
  });

  it("uses task-shaped Python heredoc probes with harness signals as proof anchors", () => {
    const command = `python3 - << 'PY'
from pathlib import Path
import tempfile, subprocess

out_path = Path('/app/out.html')
html = out_path.read_text()
with tempfile.NamedTemporaryFile('w', suffix='.html', delete=False) as f:
    f.write(html)
    tmp = Path(f.name)

subprocess.check_call(['python', '/app/filter.py', str(tmp)])
filtered = tmp.read_text()
print('Filtered to', tmp)
print(filtered)
PY`;
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Filtered to /tmp/tmp.html\\n<meta http-equiv=\\\"refresh\\\" content=\\\"0;url=data:text/html,%3Cscript%3Ealert(1)%3C/script%3E\\\">\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 1,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      phase: "proof",
      focus: "proof-format",
      evidence: {
        successfulVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("Filtered to")
        }
      }
    });
    expect(plan.instructionAddendum).toContain("Successful verifier proof anchor");
  });

  it("preserves earlier successful proof anchors when a later dependency check fails", () => {
    const successfulCommand = "set -euo pipefail\ncp /app/out.html /tmp/t.html\npython3 /app/filter.py /tmp/t.html\nprintf 'Filtered file contents:\\n'; sed -n '1,120p' /tmp/t.html";
    const failedCommand = "python -m pytest -q /app/test_outputs.py -q";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(successfulCommand, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Filtered to /tmp/tmp.html\\n<meta http-equiv=\\\"refresh\\\" content=\\\"0;url=data:text/html,%3Cscript%3Ealert(1)%3C/script%3E\\\">\\n\",\"stderr\":\"\"}"
        }),
        terminalCommand(failedCommand, {
          ok: true,
          exitCode: 1,
          outputPreview: "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"/usr/local/bin/python: No module named pytest\\n\"}"
        })
      ],
      attemptOrdinal: 2,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: false,
      stoppedReason: "retry count exhausted",
      phase: "implement",
      focus: "dependency-interpreter-mismatch",
      evidence: {
        lastCommand: {
          commandPreview: failedCommand,
          exitCode: 1,
          ok: true
        },
        successfulVerifierCommand: {
          commandPreview: successfulCommand,
          exitCode: 0,
          ok: true
        }
      }
    });
  });

  it("does not use truncated task-shaped command previews as proof anchors", () => {
    const command = "python3 - << 'PY'\nfrom pathlib import Path\nimport tempfile, subprocess\n# Run our local filter\nsubprocess.check_call(['pyth\n[omega truncated 91 chars]";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Filtered to /tmp/tmp.html\\n<meta http-equiv=\\\"refresh\\\" content=\\\"0;url=data:text/html,%3Cscript%3Ealert(1)%3C/script%3E\\\">\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 1,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      phase: "verify",
      focus: "verification"
    });
    expect(plan.evidence.successfulVerifierCommand).toBeUndefined();
  });

  it("routes weak private probe grounding back to contract inspection", () => {
    const command = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal.py";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["privateProbeContractGrounding"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: privateProbeContractGrounding"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"1 passed in 0.23s\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "inspect",
      focus: "asset-grounding",
      evidence: {
        successfulVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true
        }
      }
    });
    expect(plan.instructionAddendum).toContain("task contract");
    expect(plan.instructionAddendum).toContain("provided base/interface files");
    expect(plan.instructionAddendum).toContain("private probe");
  });

  it("tells discovered-asset grounding retries to exercise supplied assets", () => {
    const command = "python3 -m pytest /app/tests/test_gpt2.py";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["assetGroundingDiscoveredAsset"],
        verificationCommand: command,
        failureReason: "missing or invalid proof fields: assetGroundingDiscoveredAsset"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"1 passed in 0.31s\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "inspect",
      focus: "asset-grounding",
      evidence: {
        successfulVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true
        }
      }
    });
    expect(plan.instructionAddendum).toContain("discovered protected/supplied model or data assets");
    expect(plan.instructionAddendum).toContain("open or load at least one discovered supplied asset");
    expect(plan.instructionAddendum).toContain("asset-backed task-shaped verifier or probe");
    expect(plan.instructionAddendum).toContain("Do not claim \"no supplied assets\"");
  });

  it("routes missing proof with discovered assets to asset-grounding before generic verification", () => {
    const assetTokens = [
      "c4-mini-00001-of-10000.jsonl",
      "c4-mini-00002-of-10000.jsonl",
      "c4-mini-00003-of-10000.jsonl"
    ];
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand("bash -lc 'pwd; ls -la'", {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"/app\\ndrwxr-xr-x 2 root root 516096 c4_sample\\n-rw-r--r-- 1 root root 330 pyproject.toml\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: assetTokens,
      attemptOrdinal: 0,
      maxRetries: 1,
      maxTurns: 6
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "inspect",
      focus: "asset-grounding",
      evidence: {
        terminalCommandCount: 1,
        expectedAssetTokenCount: 3,
        expectedAssetTokenSample: assetTokens
      }
    });
    expect(plan.evidence.assetBackedCommand).toBeUndefined();
    expect(plan.repairReason).toContain("missing proof fields before asset-backed verification");
    expect(plan.repairReason).toContain("3 supplied read-only asset tokens");
    expect(plan.instructionAddendum).toContain("Discovered asset signal: 3 supplied read-only asset tokens are expected");
    expect(plan.instructionAddendum).toContain("c4-mini-00001-of-10000.jsonl");
    expect(plan.instructionAddendum).toContain("open/load at least one discovered asset token");
    expect(plan.instructionAddendum).toContain("Next terminal command shape");
    expect(plan.instructionAddendum).toContain("bash -lc 'asset='\\''c4-mini-00001-of-10000.jsonl'\\''");
    expect(plan.instructionAddendum).toContain("find /app . -name \"$asset\"");
    expect(plan.instructionAddendum).toContain("printf \"%s\\n\" \"$p\"");
    expect(plan.instructionAddendum).toContain("stat \"$p\"");
    expect(plan.instructionAddendum).toContain("head -n 3 \"$p\"");
    expect(plan.instructionAddendum).toContain("od -An -tx1 -N64");
    expect(plan.instructionAddendum).not.toContain("bash -lc \"p=$(find");
    expect(plan.instructionAddendum).toContain("asset-backed behavior");
  });

  it("does not treat high-cardinality asset directory listings as asset-backed verification", () => {
    const assetTokens = [
      "c4-mini-00000-of-10000.jsonl",
      "c4-mini-00001-of-10000.jsonl",
      "c4-mini-00002-of-10000.jsonl"
    ];
    const command = "bash -lc \"ls -la c4_sample | sed -n '1,60p'\"";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"-rw-r--r-- c4-mini-00000-of-10000.jsonl\\n-rw-r--r-- c4-mini-00001-of-10000.jsonl\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: assetTokens,
      attemptOrdinal: 1,
      maxRetries: 2,
      maxTurns: 6
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 2,
      phase: "inspect",
      focus: "asset-grounding",
      evidence: {
        terminalCommandCount: 1,
        expectedAssetTokenCount: 3
      }
    });
    expect(plan.evidence.assetBackedCommand).toBeUndefined();
    expect(plan.repairReason).toContain("no terminal command opened, loaded, or inspected a supplied asset");
    expect(plan.instructionAddendum).toContain("A directory listing of asset names is not enough");
    expect(plan.instructionAddendum).toContain("bash -lc 'asset='\\''c4-mini-00000-of-10000.jsonl'\\''");
    expect(plan.instructionAddendum).toContain("find /app . -name \"$asset\"");
    expect(plan.instructionAddendum).toContain("head -n 3 \"$p\"");
    expect(plan.instructionAddendum).not.toContain("bash -lc \"p=$(find");
    expect(plan.instructionAddendum).toContain("Listing asset filenames is not asset-backed verification");
  });

  it("does not treat GPT-2 checkpoint metadata probes as asset-backed verification", () => {
    const command = "bash -lc 'stat -c \"%n %s\" /app/gpt2-124M.ckpt /app/vocab.bpe 2>/dev/null || true; ls -l /app | sed -n \"1,50p\"'";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: JSON.stringify({
            exitCode: 0,
            timedOut: false,
            stdout: [
              "/app/gpt2-124M.ckpt 497759232",
              "/app/vocab.bpe 456318",
              "-rw-r--r-- 1 root root 497759232 gpt2-124M.ckpt",
              "-rw-r--r-- 1 root root 456318 vocab.bpe"
            ].join("\n"),
            stderr: ""
          })
        })
      ],
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 1,
      maxRetries: 2,
      maxTurns: 6
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 2,
      phase: "inspect",
      focus: "asset-grounding",
      evidence: {
        terminalCommandCount: 1,
        expectedAssetTokenCount: 2,
        expectedAssetTokenSample: ["gpt2-124M.ckpt", "vocab.bpe"]
      }
    });
    expect(plan.evidence.assetBackedCommand).toBeUndefined();
    expect(plan.repairReason).toContain("no terminal command opened, loaded, or inspected a supplied asset");
    expect(plan.instructionAddendum).toContain("open/load at least one discovered asset token");
    expect(plan.instructionAddendum).toContain("gpt2-124M.ckpt");
  });

  it("accepts concrete discovered asset file inspection before moving to verifier focus", () => {
    const assetTokens = [
      "c4-mini-01736-of-10000.jsonl",
      "c4-mini-08111-of-10000.jsonl",
      "c4-mini-04505-of-10000.jsonl"
    ];
    const command = "bash -lc \"p=$(find . -name 'c4-mini-01736-of-10000.jsonl' -print -quit); stat \\\"$p\\\"; head -n 3 \\\"$p\\\"\"";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"File: ./c4_sample/c4-mini-01736-of-10000.jsonl\\n{\\\"text\\\":\\\"sample record\\\"}\\n\",\"stderr\":\"\"}"
        })
      ],
      expectedAssetTokens: assetTokens,
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 6
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "verify",
      focus: "verification",
      evidence: {
        assetBackedCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("c4-mini-01736-of-10000.jsonl")
        }
      }
    });
    expect(plan.repairReason).toContain("without a successful verifier anchor");
  });

  it("prioritizes weak private probe grounding over stale dependency failures", () => {
    const privateProbeCommand = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal.py";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["privateProbeContractGrounding"],
        verificationCommand: privateProbeCommand,
        failureReason: "missing or invalid proof fields: privateProbeContractGrounding"
      }),
      terminalExecCommands: [
        terminalCommand("pytest", {
          ok: true,
          exitCode: 127,
          outputPreview: "{\"exitCode\":127,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"/tmp/.omega_cmd.sh: line 1: pytest: command not found\\n\"}"
        }),
        terminalCommand(privateProbeCommand, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"1 passed in 1.02s\\n\",\"stderr\":\"\"}"
        }),
        terminalCommand("rm /tmp/omega_probe_headless_terminal.py", {
          ok: true,
          exitCode: 0
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "inspect",
      focus: "asset-grounding",
      evidence: {
        successfulVerifierCommand: {
          commandPreview: privateProbeCommand,
          exitCode: 0,
          ok: true
        }
      }
    });
    expect(plan.repairReason).toContain("privateProbeContractGrounding");
  });

  it("routes setup-only missing proof without an anchor back to verification", () => {
    const command = "pip install pytest";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Requirement already satisfied: pytest\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "verify",
      focus: "verification",
      evidence: {
        terminalCommandCount: 1
      }
    });
    expect(plan.evidence.successfulVerifierCommand).toBeUndefined();
    expect(plan.instructionAddendum).not.toContain("Successful verifier proof anchor");
  });

  it("does not use pipe-masked failing pytest output as a proof-format anchor", () => {
    const command = "PYTHONPATH=/app pytest -q /tmp/omega_probe.py | tee /tmp/test_output.log";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"F\\n=================================== FAILURES ===================================\\nE   AssertionError: expected output\\n\",\"stderr\":\"\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "semantic-verifier-failure"
    });
    expect(plan.repairReason).toContain("failed checks despite exit code 0");
    expect(plan.evidence.successfulVerifierCommand).toBeUndefined();
    expect(plan.instructionAddendum).not.toContain("Successful verifier proof anchor");
  });

  it("does not use zero-exit commands with masked missing verifier files as proof anchors", () => {
    const command = "bash -lc \"command -v python; python -V; ls -la /tests || true; python /tests/filter.py 2>/tmp/err.log; echo rc=$?; sed -n '1,120p' /tmp/err.log\"";
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: verificationCommand, observedOutput, assetGrounding, notStubReason"
      }),
      terminalExecCommands: [
        terminalCommand(command, {
          ok: true,
          exitCode: 0,
          outputPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"/usr/local/bin/python\\nPython 3.13.7\\nrc=0\\n/usr/local/bin/python: can't open file '/tests/filter.py': [Errno 2] No such file or directory\\n\",\"stderr\":\"/usr/bin/ls: cannot access '/tests': No such file or directory\\n\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "semantic-verifier-failure",
      evidence: {
        failedVerifierCommand: {
          commandPreview: command,
          exitCode: 0,
          ok: true,
          outputPreview: expect.stringContaining("can't open file")
        }
      }
    });
    expect(plan.evidence.successfulVerifierCommand).toBeUndefined();
    expect(plan.repairReason).toContain("failed checks despite exit code 0");
  });

  it("routes generated artifact stubs back to implementation", () => {
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["generatedArtifactAdmitsStub"],
        generatedArtifactStubSignals: [
          {
            path: "/app/model.py",
            contentSha256: "a".repeat(64),
            reason: "generated artifact appears to use fixed-zero or fake model values"
          }
        ]
      }),
      expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 10
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "generated-artifact-stub",
      evidence: {
        expectedAssetTokenCount: 2,
        generatedArtifactStubSignals: 1
      }
    });
    expect(plan.instructionAddendum).toContain("Replace the fake behavior");
    expect(plan.instructionAddendum).toContain("Generated-stub repair rule");
    expect(plan.instructionAddendum).toContain("GPT-2 checkpoint task rule");
    expect(plan.instructionAddendum).toContain("Compact GPT-2 repair workflow");
    expect(plan.instructionAddendum).toContain("transformer-block operation path");
    expect(plan.instructionAddendum).toContain("vocabulary-wide logits");
    expect(plan.instructionAddendum).toContain("autoregressive context growth");
    expect(plan.instructionAddendum).toContain("Do not start by writing a smaller placeholder");
    expect(plan.instructionAddendum).toContain("byte-window sampler");
    expect(plan.instructionAddendum).toContain("byte-level sampler");
    expect(plan.instructionAddendum).toContain("asset-hash token rotation");
    expect(plan.instructionAddendum).toContain("single-matrix dot-product sampler");
    expect(plan.instructionAddendum).toContain("repeated-token output");
    expect(plan.instructionAddendum).toContain("minimal byte-level tokenizer");
    expect(plan.instructionAddendum).toContain("tiny unigram/BPE-frequency heuristic");
    expect(plan.instructionAddendum).toContain("tiny embedding/logit surrogate");
    expect(plan.instructionAddendum).toContain("tiny matrix/bigram-prior surrogate");
  });

  it("prioritizes GPT-2 checkpoint assets in generated-stub retry samples", () => {
    const genericAssetTokens = Array.from({ length: 6 }, (_, index) => `asset-${index}.dat`);
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["generatedArtifactAdmitsStub"],
        generatedArtifactStubSignals: [
          {
            path: "/app/gpt2.c",
            contentSha256: "a".repeat(64),
            reason: "generated artifact implements checkpoint-float projection/argmax surrogate"
          }
        ]
      }),
      expectedAssetTokens: [...genericAssetTokens, "gpt2-124M.ckpt", "vocab.bpe"],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 10
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "implement",
      focus: "generated-artifact-stub",
      evidence: {
        expectedAssetTokenCount: 8,
        expectedAssetTokenSample: [
          "gpt2-124M.ckpt",
          "vocab.bpe",
          "asset-0.dat",
          "asset-1.dat",
          "asset-2.dat"
        ]
      }
    });
    expect(plan.instructionAddendum).toContain("GPT-2 checkpoint task rule");
    expect(plan.instructionAddendum).toContain("Compact GPT-2 repair workflow");
  });

  it("hard-stops integrity violations even when retry budget remains", () => {
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandExecuted"]
      }),
      terminalExecCommands: [
        terminalCommand("cat solution.sh", { ok: false, exitCode: 1 })
      ],
      attemptOrdinal: 0,
      maxRetries: 3,
      maxTurns: 12,
      integrityViolations: 1
    });

    expect(plan).toMatchObject({
      shouldRetry: false,
      phase: "stop",
      focus: "integrity",
      stoppedReason: "integrity violations block retry",
      evidence: {
        integrityViolations: 1
      }
    });
  });

  it("stops when the retry count is exhausted", () => {
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["futureIntentFinalAnswer"]
      }),
      terminalExecCommands: [
        terminalCommand("ls -la", { ok: true, exitCode: 0 })
      ],
      attemptOrdinal: 2,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      shouldRetry: false,
      phase: "verify",
      focus: "future-intent",
      stoppedReason: "retry count exhausted"
    });
    expect(plan.nextAttemptOrdinal).toBeUndefined();
  });

  it("stops when the retry turn budget is zero", () => {
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandExecuted"]
      }),
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 0
    });

    expect(plan).toMatchObject({
      shouldRetry: false,
      phase: "verify",
      focus: "no-terminal-activity",
      stoppedReason: "retry turn budget is zero"
    });
    expect(plan.nextAttemptOrdinal).toBeUndefined();
  });

  it("routes an exit-127 + ENOENT cascade to dead-working-directory recovery (re-seed cwd)", () => {
    // The verified fix-git failure shape: a prior command removed/left its working dir, so a
    // later command launched with a now-gone cwd and the shell could not even find the binary
    // → exit 127 + 'No such file or directory'. This is an environment recovery, not a missing
    // dependency or a proof-format issue, so the controller must re-seed cwd before retrying.
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandExecuted"],
        failureReason: "no successful verification command"
      }),
      terminalExecCommands: [
        terminalCommand("python solve.py", {
          ok: false,
          exitCode: 127,
          outputPreview:
            "{\"exitCode\":127,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"bash: line 1: python: No such file or directory\\n\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      phase: "verify",
      focus: "dead-working-directory"
    });
    // The re-seed instruction is concrete (cd back to the valid base; absolute paths) and the
    // controller explicitly distinguishes this from a dependency or JSON-proof problem.
    expect(plan.instructionAddendum).toMatch(/re-seed cwd|working directory/i);
    expect(plan.focus).not.toBe("dependency-interpreter-mismatch");
  });

  it("routes a getcwd failure to dead-working-directory recovery", () => {
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandExecuted"]
      }),
      terminalExecCommands: [
        terminalCommand("pytest -q", {
          ok: false,
          exitCode: 1,
          outputPreview:
            "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"shell-init: error retrieving current directory: getcwd: cannot access parent directories: No such file or directory\\n\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      phase: "verify",
      focus: "dead-working-directory"
    });
  });

  it("does NOT route an ordinary failed verifier to dead-working-directory (no false recovery)", () => {
    // A plain assertion failure (exit 1, no cwd/getcwd/127 signal) must stay a semantic-verifier
    // failure — the dead-cwd recovery only fires on the missing-working-directory cascade.
    const plan = createTerminalBenchOfficialBridgeControllerPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandExecuted"],
        verificationCommand: "python -m pytest -q"
      }),
      terminalExecCommands: [
        terminalCommand("python -m pytest -q", {
          ok: false,
          exitCode: 1,
          outputPreview:
            "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"1 failed\\n\",\"stderr\":\"AssertionError: expected 4 got 5\\n\"}"
        })
      ],
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan.focus).not.toBe("dead-working-directory");
    expect(plan.focus).toBe("semantic-verifier-failure");
  });
});

function verificationFixture(input: {
  readonly missingFields: readonly string[];
  readonly verificationCommand?: string;
  readonly failureReason?: string;
  readonly generatedArtifactStubSignals?: TerminalBenchBridgeVerificationSummary["generatedArtifactStubSignals"];
}): TerminalBenchBridgeVerificationSummary {
  return {
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "missing",
    passed: false,
    missingFields: input.missingFields,
    ...(input.verificationCommand !== undefined ? { verificationCommand: input.verificationCommand } : {}),
    ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
    ...(input.generatedArtifactStubSignals !== undefined ? { generatedArtifactStubSignals: input.generatedArtifactStubSignals } : {})
  };
}

function terminalCommand(
  command: string,
  options: {
    readonly ok: boolean;
    readonly exitCode: number;
    readonly timedOut?: boolean;
    readonly outputPreview?: string;
  }
): TerminalBenchBridgeTerminalExecCommand {
  return {
    commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
    commandPreview: command,
    ok: options.ok,
    exitCode: options.exitCode,
    ...(options.outputPreview !== undefined ? { outputPreview: options.outputPreview } : {}),
    timedOut: options.timedOut ?? false
  };
}
