import { describe, expect, it } from "vitest";
import {
  createCognitiveAutoRouter,
  getCognitiveAutoRouter,
  promoteCognitiveTier,
  routeTaskCognitively,
  withCognitiveAutoRouter,
} from "./cognitive-auto-router.js";

describe("cognitive-auto-router (Zero-Flag EVC Router)", () => {
  it("routes simple read-only questions to solo_fast in <50 ms", () => {
    const decision = routeTaskCognitively({
      prompt: "Explain what the helper function in utils.ts does",
    });
    expect(decision.tier).toBe("solo_fast");
    expect(decision.suggestedApex).toBe(false);
    expect(decision.suggestedDeliberation).toBe(false);
    expect(decision.latencyMs).toBeLessThan(50);
    expect(decision.confidence).toBeGreaterThan(0.5);
  });

  it("routes targeted code mutations to solo_apex and detects required capabilities", () => {
    const decision = routeTaskCognitively({
      prompt: "Fix the login form on https://app.example.com and capture a Playwright screenshot",
      workspaceSignals: { mentionedFiles: ["src/login.ts", "src/login.test.ts"], hasTests: true },
    });
    expect(["solo_apex", "advisor_watch"]).toContain(decision.tier);
    expect(decision.suggestedApex).toBe(true);
    expect(decision.requiredCapabilities).toContain("browser");
    expect(decision.requiredCapabilities).toContain("vision");
    expect(decision.latencyMs).toBeLessThan(50);
  });

  it("routes high-stakes multi-model tasks to society_deliberation and falls back when <2 models", () => {
    const multiModel = routeTaskCognitively({
      prompt:
        "Audit and redesign the production authentication, billing migration, and database security access control architecture across multiple packages",
      workspaceSignals: {
        dirtyFiles: 5,
        availableModels: ["claude-opus-5-6", "gpt-6.3-astra", "gemini-4-hydrogen"],
      },
    });
    expect(multiModel.tier).toBe("society_deliberation");
    expect(multiModel.suggestedDeliberation).toBe(true);
    expect(multiModel.requiredCapabilities).toContain("security");
    expect(multiModel.requiredCapabilities).toContain("database");

    const singleModel = routeTaskCognitively({
      prompt:
        "Audit and redesign the production authentication, billing migration, and database security access control architecture across multiple packages",
      workspaceSignals: {
        dirtyFiles: 5,
        availableModels: ["claude-opus-5-6"],
      },
    });
    expect(singleModel.tier).not.toBe("society_deliberation");
    expect(["society_leased", "advisor_watch"]).toContain(singleModel.tier);
  });

  it("promotes tiers mid-flight on stagnation, policy violation, refusal, and effort drop", () => {
    expect(promoteCognitiveTier("solo_fast", { kind: "stagnation" })).toBe("solo_apex");
    expect(promoteCognitiveTier("solo_apex", { kind: "repeated_test_failure" })).toBe(
      "advisor_watch",
    );
    expect(
      promoteCognitiveTier(
        "solo_apex",
        { kind: "effort_drop" },
        { availableModels: ["claude-opus-5-6", "gpt-6.3-astra"] },
      ),
    ).toBe("society_deliberation");
    expect(promoteCognitiveTier("solo_fast", { kind: "policy_violation" })).toBe("advisor_watch");
  });

  it("supports reusable router instance and WeakMap attachment helpers", () => {
    const router = createCognitiveAutoRouter({
      defaultWorkspaceSignals: { availableModels: ["model-a", "model-b"] },
    });
    const carrier = withCognitiveAutoRouter({ goal: "demo" }, router);
    expect(getCognitiveAutoRouter(carrier)).toBe(router);
    expect(getCognitiveAutoRouter(undefined)).toBeUndefined();
    expect(router.promote("solo_apex", { kind: "provider_refusal" })).toBe("society_deliberation");
  });
});
