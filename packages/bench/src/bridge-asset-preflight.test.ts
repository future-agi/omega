import { describe, expect, it } from "vitest";
import {
  createTerminalBenchBridgeAssetGroundingPreflightCommand,
  createTerminalBenchInitialAssetGroundingPreflightInstructions,
  selectTerminalBenchInitialAssetGroundingPreflightToken
} from "./index.js";

describe("Terminal-Bench bridge asset preflight", () => {
  it("selects an initial preflight token only for high-cardinality clean asset sets", () => {
    const highCardinalityTokens = Array.from({ length: 51 }, (_, index) => `c4-mini-${String(index).padStart(5, "0")}-of-10000.jsonl`);

    expect(selectTerminalBenchInitialAssetGroundingPreflightToken(highCardinalityTokens)).toBe("c4-mini-00000-of-10000.jsonl");
    expect(selectTerminalBenchInitialAssetGroundingPreflightToken(highCardinalityTokens.slice(0, 50))).toBeUndefined();
    expect(selectTerminalBenchInitialAssetGroundingPreflightToken(highCardinalityTokens, { integrityViolationCount: 1 })).toBeUndefined();
    expect(selectTerminalBenchInitialAssetGroundingPreflightToken(["", "   ", "asset.jsonl"], { highCardinalityThreshold: 2 })).toBe("asset.jsonl");
  });

  it("creates the targeted single-quoted asset probe used by initial and retry preflights", () => {
    const command = createTerminalBenchBridgeAssetGroundingPreflightCommand("c4-mini-01736-of-10000.jsonl");

    expect(command.preview).toContain("bash -lc 'asset=");
    expect(command.preview).toContain("find /app . -name \"$asset\" -print -quit");
    expect(command.preview).toContain("stat \"$p\"");
    expect(command.preview).toContain("file \"$p\"");
    expect(command.preview).toContain("head -n 3 \"$p\"");
    expect(command.preview).not.toContain("bash -lc \"p=$(find");
    expect(command.inner).toContain("wc -l \"$p\"");
  });

  it("makes the initial preflight addendum context-only instead of final proof", () => {
    const instructions = createTerminalBenchInitialAssetGroundingPreflightInstructions({
      commandPreview: "bash -lc 'asset='\\''c4-mini-01736-of-10000.jsonl'\\''; stat \"$p\"'",
      exitCode: 0,
      timedOut: false,
      outputPreview: "{\"stdout\":\"/app/c4-mini-01736-of-10000.jsonl\\n  Size: 1234\\n{\\\"text\\\":\\\"sample\\\"}\"}"
    });

    expect(instructions).toContain("Bridge initial asset-grounding preflight");
    expect(instructions).toContain("before your first turn");
    expect(instructions).toContain("This preflight is not final proof");
    expect(instructions).toContain("verificationCommand must still be a task-shaped verifier command");
    expect(instructions).toContain("terminal.exec");
    expect(instructions).toContain("preflightStatus: exitCode=0, timedOut=false");
    expect(instructions).toContain("c4-mini-01736-of-10000.jsonl");
    expect(instructions).toContain("OMEGA_TB_VERIFICATION");
  });
});
