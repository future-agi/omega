import { describe, expect, it } from "vitest";
import { createMemoryWriteGate } from "@omega/memory";
import {
  ContinualLearningEngine,
  InMemoryLearningStore,
  createLearningExperiencesFromTraceEvents,
  createLearningExperiencesFromTraceLearningTrend,
  createTraceLearningTrend,
} from "./learning.js";
import type { AgentSpec, TraceEvent } from "./types.js";

const SYNTHETIC_AKIA = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const SYNTHETIC_AWS_SECRET = ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"].join("");
const SYNTHETIC_ASSIGNED = ["Ab12Cd34Ef56", "Gh78Ij90Kl12"].join("");

const TEST_AGENT: AgentSpec = {
  id: "learning-gate-agent",
  name: "Learning Gate Agent",
  role: "tester",
  instructions: "Test learning write-gate screening.",
  learning: {
    mode: "candidate",
    minConfidence: 0.5,
    scopes: ["agent"],
  },
};

function makeToolFailureEvent(id: string, traceId: string, errorText: string): TraceEvent {
  return {
    id,
    traceId,
    runId: `run-${traceId}`,
    timestamp: `2026-12-15T10:00:0${id.slice(-1)}Z`,
    kind: "tool.finished",
    agentId: TEST_AGENT.id,
    data: {
      toolName: "http_fetch",
      ok: false,
      error: errorText,
    },
  };
}

describe("learning write-gate hardening", () => {
  it("screens metadata string leaves with their key name context", async () => {
    const store = new InMemoryLearningStore();
    const item = await store.capture({
      agentId: TEST_AGENT.id,
      scope: "agent",
      status: "candidate",
      content: "Retry failed requests with exponential backoff.",
      confidence: 0.8,
      evidenceCount: 1,
      tags: ["retry"],
      metadata: {
        safeNote: "keep-this",
        secretAccessKey: SYNTHETIC_AWS_SECRET,
        api_key: SYNTHETIC_ASSIGNED,
      },
    });

    expect(item.metadata?.safeNote).toBe("keep-this");
    expect(item.metadata?.secretAccessKey).toBeUndefined();
    expect(item.metadata?.api_key).toBeUndefined();
  });

  it("screens feedback previews before truncating at 360 characters", async () => {
    const padding = `${"x".repeat(310)} `;
    const straddlingError = `${padding}${SYNTHETIC_AKIA} trailing`;
    const event = makeToolFailureEvent("ev-1", "tr-1", straddlingError);
    const experiences = createLearningExperiencesFromTraceEvents("tr-1", [event]);

    expect(experiences.length).toBeGreaterThan(0);
    for (const exp of experiences) {
      const preview = exp.metadata?.eventDataPreview;
      expect(typeof preview === "string" ? preview : "").not.toContain("AKIA");
    }

    const store = new InMemoryLearningStore();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: async (input) => ({
        ...input,
        id: "mem-1",
        createdAt: "2026-12-15T10:00:00Z",
        updatedAt: "2026-12-15T10:00:00Z",
      }),
    });
    for (const exp of experiences) {
      await engine.captureExperience(TEST_AGENT, exp);
    }
    const stored = await store.list(TEST_AGENT.id);
    for (const item of stored) {
      expect(JSON.stringify(item)).not.toContain("AKIA");
    }
  });

  it("blocks credentials inside escaped JSON embedded in prose and lower-cased key-id slugs in trendGroupKey", async () => {
    const gate = createMemoryWriteGate();
    const scope = {
      protocol: "omega.memory.scope.v1" as const,
      id: TEST_AGENT.id,
      scope: "agent" as const,
    };

    const escapedJson = `failed: {\\"api_key\\":\\"${SYNTHETIC_ASSIGNED}\\"}`;
    const escapedResult = gate.screen({ scope, content: { text: escapedJson } });
    expect(escapedResult.blocked).toBe(true);

    const store = new InMemoryLearningStore();
    const item = await store.capture({
      agentId: TEST_AGENT.id,
      scope: "agent",
      status: "candidate",
      content: "Retry failed requests with exponential backoff.",
      confidence: 0.8,
      evidenceCount: 1,
      tags: ["retry"],
      metadata: {
        trendGroupKey: `tool:http_fetch:${SYNTHETIC_AKIA.toLowerCase()}`,
      },
    });
    expect(item.metadata?.trendGroupKey).toBeUndefined();
  });

  it("screens raw trace events inside createTraceLearningTrend and prevents caller metadata override", () => {
    const events = [
      makeToolFailureEvent("ev-1", "tr-1", `upstream rejected token ${SYNTHETIC_AKIA}`),
      makeToolFailureEvent("ev-2", "tr-2", `upstream rejected token ${SYNTHETIC_AKIA}`),
    ];
    const trend = createTraceLearningTrend(events, { minOccurrences: 2 });
    expect(trend.groups.length).toBe(1);
    const group = trend.groups[0]!;
    expect(group.errors.join(" ")).not.toContain(SYNTHETIC_AKIA);
    expect(group.label).not.toContain(SYNTHETIC_AKIA);
    expect(group.recommendation).not.toContain(SYNTHETIC_AKIA);

    const experiences = createLearningExperiencesFromTraceLearningTrend(trend, {
      metadata: {
        customTag: "kept",
        trendGroupKey: `tool:http_fetch:${SYNTHETIC_AKIA.toLowerCase()}`,
        trendGroupLabel: "spoofed-label",
        errors: ["spoofed-error"],
      },
    });
    expect(experiences.length).toBe(1);
    const meta = experiences[0]!.metadata!;
    expect(meta.customTag).toBe("kept");
    expect(meta.trendGroupKey).toBe(group.key);
    expect(meta.trendGroupLabel).toBe(group.label);
    expect(meta.errors).toEqual([...group.errors]);
  });

  it("does not restore stale error-derived trendGroupKey when promote() receives an older copy", async () => {
    const store = new InMemoryLearningStore();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: async (input) => ({
        ...input,
        id: "mem-promoted",
        createdAt: "2026-12-15T10:00:00Z",
        updatedAt: "2026-12-15T10:00:00Z",
      }),
    });
    const captured = await store.capture({
      agentId: TEST_AGENT.id,
      scope: "agent",
      status: "approved",
      content: "Validate tool arguments before invoking http_fetch.",
      confidence: 0.85,
      evidenceCount: 1,
      tags: ["tool", "http_fetch"],
      metadata: {
        kind: "tool_failure",
        source: "trace_trend",
        trendGroupKey: "tool:http_fetch:unknown",
      },
    });
    const staleCopy = {
      ...captured,
      metadata: {
        ...(captured.metadata ?? {}),
        trendGroupKey: "tool:http_fetch:legacy-error-slug",
      },
    };
    const promoted = await engine.promote(TEST_AGENT, staleCopy);
    expect(promoted.status).toBe("promoted");
    expect(promoted.metadata?.trendGroupKey).toBe("tool:http_fetch:unknown");
  });
});
