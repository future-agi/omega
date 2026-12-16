import { describe, expect, it } from "vitest";
import {
  classifyAutoModelTask,
  formatAutoModelTurnReceipt,
  parseAutoModelArgument,
  selectAutoModelForTurn,
  type AutoModelCandidate,
} from "./auto-model-selector.js";

describe("auto-model-selector (item 3)", () => {
  const configuredCandidates: readonly AutoModelCandidate[] = [
    {
      vendor: "anthropic",
      configured: true,
      defaultModel: "claude-sonnet-4-6",
      models: ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-6"],
    },
    {
      vendor: "openai",
      configured: true,
      defaultModel: "gpt-5-mini",
      models: ["gpt-5-nano", "gpt-5-mini", "gpt-5.4"],
    },
    {
      vendor: "google",
      configured: false,
      defaultModel: "gemini-2.5-flash",
      models: ["gemini-2.5-flash", "gemini-2.5-pro"],
    },
  ];

  it("parses /model auto on/off/status commands cleanly", () => {
    expect(parseAutoModelArgument("auto")).toEqual({ action: "on" });
    expect(parseAutoModelArgument("auto on")).toEqual({ action: "on" });
    expect(parseAutoModelArgument("AUTO OFF")).toEqual({ action: "off" });
    expect(parseAutoModelArgument("auto status")).toEqual({ action: "status" });
    expect(parseAutoModelArgument("gpt-5")).toBeUndefined();
    expect(parseAutoModelArgument("auto unknown")).toBeUndefined();
  });

  it("classifies short queries as fast, complex engineering as frontier, and images as multimodal", () => {
    expect(classifyAutoModelTask({ prompt: "hi" }).tier).toBe("fast");
    expect(
      classifyAutoModelTask({
        prompt: "refactor auth module to fix race condition in token refresh",
      }).tier,
    ).toBe("frontier");
    expect(classifyAutoModelTask({ prompt: "inspect @shot.png", hasImages: true }).tier).toBe(
      "multimodal",
    );
    expect(
      classifyAutoModelTask({ prompt: "write a helper that formats dates nicely in TypeScript" })
        .tier,
    ).toBe("balanced");
  });

  it("picks across configured vendors per turn without using unconfigured vendors", () => {
    const fastPick = selectAutoModelForTurn({
      prompt: "what is 2+2?",
      candidates: configuredCandidates,
      currentVendor: "anthropic",
      currentModel: "claude-opus-4-6",
    });
    expect(fastPick.tier).toBe("fast");
    expect(fastPick.vendor).not.toBe("google");
    expect(fastPick.model).toMatch(/haiku|nano|mini/);
    expect(formatAutoModelTurnReceipt(fastPick)).toContain(fastPick.model);
    expect(formatAutoModelTurnReceipt(fastPick)).toContain(fastPick.reason);

    const frontierPick = selectAutoModelForTurn({
      prompt:
        "architect a multi-file migration and audit for race conditions across storage engines",
      candidates: configuredCandidates,
      currentVendor: "openai",
      currentModel: "gpt-5-nano",
    });
    expect(frontierPick.tier).toBe("frontier");
    expect(frontierPick.model).toMatch(/opus|gpt-5\.4/);
    expect(frontierPick.switched).toBe(true);
  });

  it("stays safe on single echo/stub sessions with no configured vendors", () => {
    const echoPick = selectAutoModelForTurn({
      prompt: "hello",
      candidates: [{ vendor: "echo", configured: true, defaultModel: "echo" }],
      currentVendor: "echo",
      currentModel: "echo",
    });
    expect(echoPick.vendor).toBe("echo");
    expect(echoPick.model).toBe("echo");
    expect(echoPick.switched).toBe(false);
    expect(echoPick.reason).toContain("kept active model");
  });
});
