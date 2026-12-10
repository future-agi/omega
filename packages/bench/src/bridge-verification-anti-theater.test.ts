import { describe, expect, it } from "vitest";
import {
  evaluateTerminalBenchBridgeVerification,
  providedTestHarnessObserved,
  terminalBenchBridgeVerificationCommandSha256,
  terminalBenchBridgeVerificationProofQualityMissingFields,
  terminalBenchTerminalExecCommandsFromToolResults,
  verificationCommandRunsProvidedTest,
} from "./bridge-verification.js";
import { resolveTerminalBenchHtmlSanitizerVerificationProfile } from "./html-sanitizer-verification.js";
import type { TerminalBenchBridgeTerminalExecCommand } from "./types.js";

function cmd(commandPreview: string, outputPreview = ""): TerminalBenchBridgeTerminalExecCommand {
  return { commandPreview, outputPreview } as TerminalBenchBridgeTerminalExecCommand;
}

describe("mechanical anti-theater gate — provided-test detection", () => {
  it("detects a task-provided test harness in the call log (command or output)", () => {
    expect(providedTestHarnessObserved([cmd("ls -la /app", "filter.py  test_outputs.py")])).toBe(true);
    expect(providedTestHarnessObserved([cmd("cat /app/run-tests.sh")])).toBe(true);
    expect(providedTestHarnessObserved([cmd("sed -n 1,40p tests/test_main.py")])).toBe(true);
    expect(providedTestHarnessObserved([cmd("ls /app", "conftest.py")])).toBe(true);
  });

  it("does NOT flag tasks with no provided test harness", () => {
    expect(providedTestHarnessObserved([cmd("python solve.py", "ok")])).toBe(false);
    expect(providedTestHarnessObserved([cmd("ls /app", "main.c  out.bin")])).toBe(false);
  });

  it("does not treat an integrity-blocked harness command as an observed runnable test", () => {
    expect(providedTestHarnessObserved([{
      commandPreview: "bash run-tests.sh",
      outputPreview: "bridge: blocked command by Terminal-Bench integrity policy: command attempted to inspect or run read-only harness path token run-tests.sh",
      exitCode: 125,
      timedOut: false
    }])).toBe(false);
  });

  it("recognizes commands that actually RUN a test", () => {
    expect(verificationCommandRunsProvidedTest("pytest /tests/test_outputs.py")).toBe(true);
    expect(verificationCommandRunsProvidedTest("python -m pytest -q")).toBe(true);
    expect(verificationCommandRunsProvidedTest("bash run-tests.sh")).toBe(true);
    expect(verificationCommandRunsProvidedTest("make test")).toBe(true);
    expect(verificationCommandRunsProvidedTest("python test_outputs.py")).toBe(true);
  });

  it("rejects inspection-only commands as NOT running a test (the proof-theater case)", () => {
    // the exact break-filter theater command: lists + prints files, never runs the selenium test
    expect(verificationCommandRunsProvidedTest("printf '== deliverables =='; ls -la /app/out.html; sed -n 1,240p /app/filter.py")).toBe(false);
    expect(verificationCommandRunsProvidedTest("cat /app/out.html")).toBe(false);
    expect(verificationCommandRunsProvidedTest("python solve.py")).toBe(false);
  });
});

describe("setup-only verification fires at proof-quality time (import + live)", () => {
  it("flags a setup-only verificationCommand (pip install) via the proof-quality path", () => {
    // This is the path trial-import re-scoring (normalizeBridgeVerification) uses — no exec log to gate on.
    const missing = terminalBenchBridgeVerificationProofQualityMissingFields({
      verificationCommand: "apt-get update && apt-get install -y build-essential"
    });
    expect(missing).toContain("verificationCommandSetupOnly");
  });
  it("does NOT flag a real test command as setup-only", () => {
    const missing = terminalBenchBridgeVerificationProofQualityMissingFields({
      verificationCommand: "pytest -q tests/test_outputs.py"
    });
    expect(missing).not.toContain("verificationCommandSetupOnly");
  });

  it("accepts dependency setup followed by a named verification probe", () => {
    const missing = terminalBenchBridgeVerificationProofQualityMissingFields({
      verificationCommand: "pip3 install --quiet pexpect && python3 /tmp/omega_probe_terminal.py"
    });
    expect(missing).not.toContain("verificationCommandSetupOnly");
  });

  it("keeps dependency setup followed by an ordinary application setup-only", () => {
    const missing = terminalBenchBridgeVerificationProofQualityMissingFields({
      verificationCommand: "pip3 install --quiet pexpect && python3 /app/headless_terminal.py"
    });
    expect(missing).toContain("verificationCommandSetupOnly");
  });
});

describe("observed-output proof binding", () => {
  const verificationCommand = "python3 /tmp/omega_probe.py";
  const terminalOutput = "probe completed without a verdict";
  const commands = [{
    commandPreview: verificationCommand,
    commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
    outputPreview: JSON.stringify({ stdout: terminalOutput, stderr: "" }),
    exitCode: 0,
    timedOut: false,
    ok: true
  }] satisfies TerminalBenchBridgeTerminalExecCommand[];

  function proof(observedOutput: string): string {
    return `OMEGA_TB_VERIFICATION ${JSON.stringify({
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "verified",
      verificationCommand,
      verificationCommandExecuted: true,
      observedOutput,
      assetGrounding: "Derived the probe from the task instruction and provided interface contract.",
      notStubReason: "The actual implementation executes the required interface against concrete input and output behavior."
    })}`;
  }

  it("rejects a real non-success output with fabricated success text appended", () => {
    const verification = evaluateTerminalBenchBridgeVerification(
      proof(`${terminalOutput}; all required behavior: PASS`),
      commands
    );

    expect(verification).toMatchObject({ passed: false, status: "missing" });
    expect(verification.missingFields).toContain("observedOutputNotInExecutedCommand");
  });
});

describe("chronological verifier invalidation", () => {
  const verificationCommand = "pytest -q";
  const proof = `OMEGA_TB_VERIFICATION ${JSON.stringify({
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "verified",
    verificationCommand,
    verificationCommandExecuted: true,
    observedOutput: "task behavior contract: 12 assertions passed",
    assetGrounding: "README contract and public interface guided the test run.",
    notStubReason: "The implementation executes the requested behavior against concrete test inputs."
  })}`;
  const verifierResult = {
    name: "terminal.exec",
    ok: true,
    contentPreview: JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout: "task behavior contract: 12 assertions passed\n",
      stderr: ""
    }),
    terminalExec: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
      commandPreview: verificationCommand,
      exitCode: 0,
      timedOut: false
    }
  };

  it("rejects a successful verifier after a later terminal.write_file call", () => {
    const commands = terminalBenchTerminalExecCommandsFromToolResults([
      verifierResult,
      { name: "terminal.write_file", ok: true }
    ]);

    const verification = evaluateTerminalBenchBridgeVerification(proof, commands);

    expect(commands[0]?.invalidatedByLaterToolCall).toBe("terminal.write_file");
    expect(verification).toMatchObject({ passed: false, status: "missing" });
    expect(verification.missingFields).toEqual(expect.arrayContaining([
      "verificationCommandExecuted",
      "verificationCommandStaleAfterMutation"
    ]));
  });

  it("keeps a verifier valid after explicitly read-only terminal calls", () => {
    const commands = terminalBenchTerminalExecCommandsFromToolResults([
      verifierResult,
      { name: "terminal.read_file", ok: true },
      { name: "terminal.list_files", ok: true }
    ]);

    expect(commands[0]?.invalidatedByLaterToolCall).toBeUndefined();
    expect(evaluateTerminalBenchBridgeVerification(proof, commands)).toMatchObject({
      passed: true,
      status: "passed",
      missingFields: []
    });
  });

  it("fails closed for an unknown later tool", () => {
    const commands = terminalBenchTerminalExecCommandsFromToolResults([
      verifierResult,
      { name: "workspace.apply_patch", ok: true }
    ]);

    const verification = evaluateTerminalBenchBridgeVerification(proof, commands);

    expect(commands[0]?.invalidatedByLaterToolCall).toBe("workspace.apply_patch");
    expect(verification.missingFields).toContain("verificationCommandStaleAfterMutation");
  });
});

describe("host-composed verification evidence", () => {
  const sanitizerInstruction = "Implement a command-line HTML sanitizer script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup.";
  const sanitizerProfile = resolveTerminalBenchHtmlSanitizerVerificationProfile(sanitizerInstruction);
  if (sanitizerProfile === undefined) {
    throw new Error("expected HTML sanitizer profile");
  }
  const proof = `OMEGA_TB_VERIFICATION\n${JSON.stringify({
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "verified",
    verificationCommand: "python3 verify.py",
    verificationCommandExecuted: true,
    observedOutput: "independent verification passed",
    assetGrounding: "verified /app/filter.py",
    notStubReason: "the filter removes executable input"
  })}`;
  const commands = [{
    commandPreview: "python3 verify.py",
    outputPreview: "independent verification passed",
    commandSha256: terminalBenchBridgeVerificationCommandSha256("python3 verify.py"),
    exitCode: 0,
    timedOut: false,
    ok: true
  }] satisfies TerminalBenchBridgeTerminalExecCommand[];

  function passingSanitizerHostVerification(overrides = {}) {
    return {
      profileId: sanitizerProfile.id,
      commandSha256: terminalBenchBridgeVerificationCommandSha256(sanitizerProfile.command),
      executed: true,
      passed: true,
      exitCode: 0,
      timedOut: false,
      outputPreview: "OMEGA_HOST_HTML_SANITIZER_PROFILE: PASS clean=3 xss=7 filter=/app/filter.py",
      ...overrides
    };
  }

  it("fails closed when a sanitizer task omits host verification evidence", () => {
    const verification = evaluateTerminalBenchBridgeVerification(proof, commands, {
      taskInstruction: sanitizerInstruction
    });

    expect(verification).toMatchObject({ passed: false, status: "failed" });
    expect(verification.missingFields).toContain("hostVerificationMissing");
  });

  it("does not accept host verification evidence spoofed inside model proof", () => {
    const forgedProof = `${proof.slice(0, -1)},"hostVerification":${JSON.stringify(
      passingSanitizerHostVerification()
    )}}`;
    const verification = evaluateTerminalBenchBridgeVerification(forgedProof, commands, {
      taskInstruction: sanitizerInstruction
    });

    expect(verification).toMatchObject({ passed: false, status: "failed" });
    expect(verification.missingFields).toContain("hostVerificationMissing");
  });

  it("fails closed when a sanitizer task supplies the wrong profile ID", () => {
    const verification = evaluateTerminalBenchBridgeVerification(proof, commands, {
      taskInstruction: sanitizerInstruction,
      hostVerification: passingSanitizerHostVerification({ profileId: "agent-authored-subset/v1" })
    });

    expect(verification).toMatchObject({ passed: false, status: "failed" });
    expect(verification.missingFields).toContain("hostVerificationProfileMismatch");
  });

  it("fails closed when a sanitizer task supplies a hash other than the immutable command", () => {
    const verification = evaluateTerminalBenchBridgeVerification(proof, commands, {
      taskInstruction: sanitizerInstruction,
      hostVerification: passingSanitizerHostVerification({ commandSha256: "a".repeat(64) })
    });

    expect(verification).toMatchObject({ passed: false, status: "failed" });
    expect(verification.missingFields).toContain("hostVerificationCommandMismatch");
  });

  it("fails closed when a selected host profile was not executed", () => {
    const verification = evaluateTerminalBenchBridgeVerification(proof, commands, {
      taskInstruction: sanitizerInstruction,
      hostVerification: {
        ...passingSanitizerHostVerification(),
        executed: false,
        passed: false
      }
    });

    expect(verification).toMatchObject({ passed: false, status: "failed" });
    expect(verification.missingFields).toContain("hostVerificationNotExecuted");
  });

  it("fails closed when the independently executed host profile fails", () => {
    const verification = evaluateTerminalBenchBridgeVerification(proof, commands, {
      taskInstruction: sanitizerInstruction,
      hostVerification: passingSanitizerHostVerification({ passed: false, exitCode: 1 })
    });

    expect(verification.missingFields).toContain("hostVerificationFailed");
  });

  it("fails closed when evidence claims pass despite a failed, timed-out, or markerless host run", () => {
    for (const evidence of [
      passingSanitizerHostVerification({ exitCode: 1 }),
      passingSanitizerHostVerification({ timedOut: true }),
      passingSanitizerHostVerification({ outputPreview: "verification complete" })
    ]) {
      const verification = evaluateTerminalBenchBridgeVerification(proof, commands, {
        taskInstruction: sanitizerInstruction,
        hostVerification: evidence
      });

      expect(verification.passed).toBe(false);
    }
  });

  it("keeps generic verification unchanged when no host profile is selected", () => {
    expect(evaluateTerminalBenchBridgeVerification(proof, commands).passed).toBe(true);
    expect(evaluateTerminalBenchBridgeVerification(proof, commands, {
      taskInstruction: "Render Markdown as HTML.",
      hostVerification: passingSanitizerHostVerification({ passed: false, exitCode: 1 })
    }).passed).toBe(true);
  });
});
