import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelProvider, ToolCall, ToolResult } from "@omega/core";
import { buildOrgans } from "./organs.js";
import { fullProfile } from "./profiles.js";
import { createVerifyGate } from "./verify-gate.js";

function shellCall(command: string): ToolCall {
  return { id: "c1", name: "shell", arguments: { command } };
}

function okResult(stdout: string, stderr = ""): ToolResult {
  return { id: "c1", name: "shell", ok: true, content: { exitCode: 0, stdout, stderr } };
}

describe("verify-gate multi-language evidence & strict fallback filter", () => {
  it("recognizes genuine Go test output when extendedTestRunners is enabled while still rejecting spoofed pytest output", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-vg-go-"));
    try {
      writeFileSync(join(dir, "go.mod"), "module example.com/app\ngo 1.22\n");
      const defaultGate = createVerifyGate(dir);
      const gate = createVerifyGate(dir, { extendedTestRunners: true });
      const call = shellCall("go test ./...");
      expect(gate.invokesEntryPoint(call)).toBe(true);
      expect(defaultGate.testsRan!(call, okResult("ok  \texample.com/app\t0.012s\n"))).toBe(false);
      expect(gate.testsRan!(call, okResult("ok  \texample.com/app\t0.012s\n"))).toBe(true);
      expect(gate.testsRan!(call, okResult("PASS\n"))).toBe(true);
      expect(gate.testsRan!(call, okResult("FAIL\texample.com/app\t0.012s\n"))).toBe(false);
      expect(gate.testsRan!(call, okResult("1 passed in 0.01s\n"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recognizes genuine Cargo test output when extendedTestRunners is enabled while rejecting 0 passed and spoofed pytest output", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-vg-cargo-"));
    try {
      writeFileSync(join(dir, "Cargo.toml"), "[package]\nname = \"app\"\nversion = \"0.1.0\"\n");
      const defaultGate = createVerifyGate(dir);
      const gate = createVerifyGate(dir, { extendedTestRunners: true });
      const call = shellCall("cargo test");
      expect(gate.invokesEntryPoint(call)).toBe(true);
      expect(defaultGate.testsRan!(call, okResult("test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured\n"))).toBe(false);
      expect(gate.testsRan!(call, okResult("test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured\n"))).toBe(true);
      expect(gate.testsRan!(call, okResult("test result: ok. 0 passed; 0 failed; 0 ignored\n"))).toBe(false);
      expect(gate.testsRan!(call, okResult("test result: FAILED. 2 passed; 1 failed\n"))).toBe(false);
      expect(gate.testsRan!(call, okResult("1 passed in 0.01s\n"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recognizes Vitest, Jest, Mocha, and CTest output under npm test when extendedTestRunners is enabled", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-vg-js-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "app", scripts: { test: "vitest run" } }));
      const defaultGate = createVerifyGate(dir);
      const gate = createVerifyGate(dir, { extendedTestRunners: true });
      const call = shellCall("npm test");
      expect(gate.invokesEntryPoint(call)).toBe(true);
      expect(defaultGate.testsRan!(call, okResult("Tests:       3 passed, 3 total\n"))).toBe(false);
      expect(gate.testsRan!(call, okResult(" Test Files  1 passed (1)\n      Tests  7 passed (7)\n"))).toBe(true);
      expect(gate.testsRan!(call, okResult("Tests:       3 passed, 3 total\n"))).toBe(true);
      expect(gate.testsRan!(call, okResult("  5 passing (12ms)\n"))).toBe(true);
      expect(gate.testsRan!(call, okResult("100% tests passed, 0 tests failed out of 4\n"))).toBe(true);
      expect(gate.testsRan!(call, okResult("Tests:       1 failed, 2 passed, 3 total\n"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects trivial read-only commands as fallback verification only when strictFallbackCommands is true", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-vg-fb-"));
    try {
      const defaultGate = createVerifyGate(dir);
      expect(defaultGate.acceptsFallbackCall).toBeUndefined();

      const strictGate = createVerifyGate(dir, { strictFallbackCommands: true });
      expect(strictGate.acceptsFallbackCall).toBeTypeOf("function");
      expect(strictGate.acceptsFallbackCall!(shellCall("ls -la"))).toBe(false);
      expect(strictGate.acceptsFallbackCall!(shellCall("cat output.txt | head -n 5"))).toBe(false);
      expect(strictGate.acceptsFallbackCall!(shellCall("git status && pwd"))).toBe(false);
      expect(strictGate.acceptsFallbackCall!(shellCall("python3 verify.py"))).toBe(true);
      expect(strictGate.acceptsFallbackCall!(shellCall("ls && node check.mjs"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("buildOrgans forwards skipUnreadMetacognition to RuntimeContextManager", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "stub",
      supports: ["text"],
      async generate() {
        calls += 1;
        return { content: JSON.stringify({ confidence: 0.2, rationale: "low" }) };
      }
    };
    const organs = buildOrgans({
      organs: fullProfile().organs,
      provider,
      skipUnreadMetacognition: true
    });
    expect(organs.contextManager).toBeDefined();
    const review = await organs.contextManager!.reviewTurn({
      turn: 4,
      lastAction: "shell",
      lastOutcome: "shell: failed",
      anchor: { systemPrompt: "sys", goal: "fix", constraints: [] },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "fix" },
        { role: "assistant", content: "x".repeat(40_000) }
      ],
      estTokens: 20_000,
      rotSignals: [],
      repeatCount: 2,
      turnsSinceCoreProgress: 2,
      sandboxId: "sbx"
    });
    expect(calls).toBe(0);
    expect(review.fokSource).toBe("proxy");
  });
});
