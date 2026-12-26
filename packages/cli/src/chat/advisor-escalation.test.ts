import { describe, expect, it } from "vitest";
import {
  evaluateAdvisorEscalation,
  formatStatusAdvisorTag,
  parseAdvisorSlashCommand,
} from "./advisor-escalation.js";
import { createSocietyTreeFold } from "../society/fold-tree.js";
import { formatSocietyDeliberationTag } from "./tui/components/SocietyActivityPanel.js";
import { statusAdvisorTag } from "./tui/components/StatusBar.js";

describe("advisor-escalation & society deliberation telemetry", () => {
  it("keeps healthy simple turns on solo with zero escalation overhead", () => {
    const res = evaluateAdvisorEscalation(
      {
        prompt: "What is 2 + 2?",
        configuredModels: ["claude-opus-5-5", "gpt-6.3-astra"],
      },
      "auto",
    );
    expect(res.escalate).toBe(false);
    expect(res.target).toBe("solo");
    expect(res.routingDecision).toBeDefined();
  });

  it("auto-escalates to deliberation_panel on stagnation, high-risk mutation, refusal, and effort drop", () => {
    const models = ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-hydrogen"];

    const stag = evaluateAdvisorEscalation(
      { stagnationDetected: true, configuredModels: models },
      "auto",
    );
    expect(stag.escalate).toBe(true);
    expect(stag.target).toBe("deliberation_panel");
    expect(stag.trigger).toBe("stagnation");

    const risk = evaluateAdvisorEscalation(
      { preMutationRisk: "critical", configuredModels: models },
      "auto",
    );
    expect(risk.escalate).toBe(true);
    expect(risk.target).toBe("deliberation_panel");
    expect(risk.trigger).toBe("high_risk_mutation");

    const refusal = evaluateAdvisorEscalation(
      { candidateAnswer: "I cannot assist with that request.", configuredModels: models },
      "auto",
    );
    expect(refusal.escalate).toBe(true);
    expect(refusal.target).toBe("deliberation_panel");
    expect(refusal.trigger).toBe("provider_refusal");

    const drop = evaluateAdvisorEscalation(
      {
        reasoningEffortSample: { requestedEffort: "high", reasoningTokens: 0, outputTokens: 120 },
        configuredModels: models,
      },
      "auto",
    );
    expect(drop.escalate).toBe(true);
    expect(drop.target).toBe("deliberation_panel");
    expect(drop.trigger).toBe("effort_drop");
  });

  it("parses /advisor [auto|panel|single|off|status] [--json] and formats StatusBar & SocietyActivityPanel tags", () => {
    const env: Record<string, string | undefined> = {
      OMEGA_ADVISOR_MODELS: "claude-opus-5-5,gpt-6.3-astra,gemini-4-hydrogen",
    };
    const panel = parseAdvisorSlashCommand("/advisor panel --json", "auto", env);
    expect(panel?.handled).toBe(true);
    expect(panel?.mode).toBe("panel");
    expect(panel?.json?.panelReady).toBe(true);
    expect(env["OMEGA_ADVISOR_MODE"]).toBe("panel");

    expect(formatStatusAdvisorTag({ mode: "auto" })).toBe("🧭 advisor:auto");
    expect(formatStatusAdvisorTag({ mode: "panel", panelSize: 3 })).toBe("⚖ panel(3)");
    expect(formatStatusAdvisorTag({ mode: "off" })).toBeUndefined();
    expect(statusAdvisorTag({ advisor: { mode: "panel", panelSize: 3 } })).toBe("⚖ panel(3)");
    expect(statusAdvisorTag({ advisor: { mode: "off" } })).toBeUndefined();

    const fold = createSocietyTreeFold();
    fold.apply({ kind: "deliberation", round: 2, agents: 3, quorum: 2, route: "peer_refined" });
    const snap = fold.snapshot();
    expect(snap.deliberation).toEqual({ round: 2, agents: 3, quorum: 2, route: "peer_refined" });
    expect(formatSocietyDeliberationTag(snap.deliberation)).toBe(
      "deliberation: round 2 · 3 agents · 2/3 quorum",
    );
  });
});
