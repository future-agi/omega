import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelProvider } from "../types.js";
import {
  CHANGED_LINES_HEADING,
  ChatTurnPrompts,
  DEFAULT_LIVING_BRIEF_MARKER,
  DETAILED_SECTION_HEADING,
  OF_THIS_RUN_SYMBOL,
  keepsOneSystemPrompt,
} from "./stable-prompt.js";

function makeSpec(
  overrides: {
    readonly date?: string;
    readonly approval?: string;
    readonly memoryLine?: string;
    readonly awarenessBody?: string;
    readonly project?: string;
    readonly brief?: string;
  } = {},
): AgentSpec {
  const parts = [
    "You are Omega.",
    [
      "# Operating environment",
      `- Today's date: ${overrides.date ?? "2026-01-15"}`,
      `- Approval posture: ${overrides.approval ?? "default"}`,
      "- Browser autonomy: ask",
    ].join("\n"),
    [
      "# Omega TUI Self-Awareness",
      overrides.awarenessBody ?? "Short awareness summary.",
      overrides.memoryLine ??
        "- Memory: mem=on(learn=on, ep=3/dr=1(/dream)), trajectdb=local[7;recall=on](/trajectdb), skills=0.",
      "- Tools: shell, file_read",
    ].join("\n"),
    overrides.project ?? "# Project instructions\n- Tools: use pnpm",
    overrides.brief,
  ].filter((part): part is string => part !== undefined);
  return {
    id: "agent-1",
    name: "Omega",
    model: "gpt-6.3-astra",
    instructions: parts.join("\n\n"),
  };
}

function makeProvider(route: ModelProvider["route"], keepsTurnHints = true): ModelProvider {
  return {
    id: "m",
    supports: ["text"],
    keepsTurnHints,
    route,
    generate: async () => ({ content: "" }),
  };
}

describe("prompt-discipline stable-prompt", () => {
  it("keeps the first system prompt stable while settings lines move into turn notes", () => {
    const prompts = new ChatTurnPrompts();
    const first = prompts.next({ spec: makeSpec(), keep: true, historyLength: 0 });
    expect(first.spec.instructions).toContain(
      "- Memory: mem=on(learn=on), trajectdb=local[recall=on](/trajectdb), skills=0.",
    );
    expect(first.run[OF_THIS_RUN_SYMBOL]).toEqual({ note: "", recall: true });

    const second = prompts.next({
      spec: makeSpec({ date: "2026-01-16", approval: "auto" }),
      keep: true,
      historyLength: 2,
    });
    expect(second.spec.instructions).toBe(first.spec.instructions);
    expect(second.run[OF_THIS_RUN_SYMBOL]).toEqual({
      note: `${CHANGED_LINES_HEADING}\n- Today's date: 2026-01-16\n- Approval posture: auto`,
      recall: true,
    });

    // Returning to initial settings emits an empty turn delta.
    const third = prompts.next({ spec: makeSpec(), keep: true, historyLength: 4 });
    expect(third.spec.instructions).toBe(first.spec.instructions);
    expect(third.run[OF_THIS_RUN_SYMBOL]).toEqual({ note: "", recall: true });
  });

  it("re-composes when non-state text changes or a new conversation starts", () => {
    const prompts = new ChatTurnPrompts();
    const first = prompts.next({ spec: makeSpec(), keep: true, historyLength: 0 });
    const changedProject = makeSpec({ project: "# Project instructions\n- Tools: use npm" });
    const next = prompts.next({ spec: changedProject, keep: true, historyLength: 2 });
    expect(next.spec.instructions).not.toBe(first.spec.instructions);
    expect(next.spec.instructions).toContain("- Tools: use npm");
    expect(next.run[OF_THIS_RUN_SYMBOL]?.note).toBe("");

    const reset = prompts.next({
      spec: makeSpec({ approval: "auto" }),
      keep: true,
      historyLength: 0,
    });
    expect(reset.spec.instructions).toContain("- Approval posture: auto");
  });

  it("splits living brief, detailed self-awareness section, and turn note behind the turn", () => {
    const seenProvenance: Array<[string, string]> = [];
    const prompts = new ChatTurnPrompts({
      preserveLineProvenance: (original, stripped) => {
        seenProvenance.push([original, stripped]);
        return stripped;
      },
    });
    const base = makeSpec();
    const first = prompts.next({ spec: base, keep: true, historyLength: 0 });
    expect(seenProvenance.length).toBe(1);
    expect(seenProvenance[0]?.[0]).toContain("ep=3/dr=1(/dream)");
    expect(seenProvenance[0]?.[1]).not.toContain("ep=3");

    const brief = `${DEFAULT_LIVING_BRIEF_MARKER}\n# OMEGA-MEMORY.md\n- Keep prefix warm`;
    const detailed = makeSpec({ awarenessBody: "Full awareness details for this question." });
    const second = prompts.next({
      spec: makeSpec({ brief }),
      detailed,
      note: "Earlier work: commit 123",
      keep: true,
      historyLength: 2,
    });
    expect(second.spec.instructions).toBe(first.spec.instructions);
    const turnNote = second.run[OF_THIS_RUN_SYMBOL]?.note ?? "";
    expect(turnNote).toContain(brief);
    expect(turnNote).toContain(
      `${DETAILED_SECTION_HEADING}\n\n# Omega TUI Self-Awareness\nFull awareness details for this question.`,
    );
    expect(turnNote.endsWith("\n\nEarlier work: commit 123")).toBe(true);
  });

  it("composes fresh instructions without OF_THIS_RUN on routes where keep is false", () => {
    const prompts = new ChatTurnPrompts();
    const spec = makeSpec();
    const detailed = makeSpec({ awarenessBody: "Full awareness details." });
    const plain = prompts.next({ spec, keep: false, historyLength: 0 });
    expect(plain).toEqual({ spec, run: {} });
    expect(plain.spec).toBe(spec);

    const withExtras = prompts.next({
      spec,
      detailed,
      chatBefore: "Prior chat marker",
      note: "Turn recall",
      keep: false,
      historyLength: 2,
    });
    expect(withExtras.run).toEqual({});
    expect(withExtras.spec.instructions).toBe(
      `${detailed.instructions}\n\nPrior chat marker\n\nTurn recall`,
    );
  });

  it("evaluates keepsOneSystemPrompt accurately and supports optional routeBilling", () => {
    const at = (providerId: string, endpointId = "api") => ({
      providerId,
      endpointId,
      modelId: "m",
    });
    expect(keepsOneSystemPrompt(makeProvider(at("anthropic")), {})).toBe(true);
    expect(keepsOneSystemPrompt(makeProvider(at("openai")), {})).toBe(true);
    expect(keepsOneSystemPrompt(makeProvider(at("openai", "codex")), {})).toBe(true);
    expect(
      keepsOneSystemPrompt(makeProvider(at("anthropic")), {
        ANTHROPIC_BASE_URL: "https://proxy.example",
      }),
    ).toBe(false);
    expect(
      keepsOneSystemPrompt(makeProvider(at("openai")), {
        OPENAI_BASE_URL: "https://proxy.example/v1",
      }),
    ).toBe(false);
    expect(keepsOneSystemPrompt(makeProvider(at("anthropic"), false), {})).toBe(false);
    expect(keepsOneSystemPrompt(makeProvider(at("openrouter")), {})).toBe(false);
    expect(keepsOneSystemPrompt(makeProvider(undefined), {})).toBe(false);
    expect(keepsOneSystemPrompt(undefined, {})).toBe(false);

    const billing = (route: { readonly providerId: string }) =>
      route.providerId === "anthropic" ? "plan" : undefined;
    expect(keepsOneSystemPrompt(makeProvider(at("anthropic")), {}, { routeBilling: billing })).toBe(
      false,
    );
    expect(
      keepsOneSystemPrompt(makeProvider(at("openai", "codex")), {}, { routeBilling: () => "plan" }),
    ).toBe(true);
  });

  it("ignores Object.prototype pollution on provider, env, and prompt input", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.keepsTurnHints = true;
    proto.ANTHROPIC_BASE_URL = "https://polluted.invalid";
    proto.OPENAI_BASE_URL = "https://polluted.invalid";
    proto.keep = true;
    try {
      const noHints = {
        id: "m",
        supports: ["text"] as const,
        route: { providerId: "anthropic", endpointId: "api", modelId: "m" },
        generate: async () => ({ content: "" }),
      };
      expect(keepsOneSystemPrompt(noHints, {})).toBe(false);
      expect(
        keepsOneSystemPrompt(
          makeProvider({ providerId: "anthropic", endpointId: "api", modelId: "m" }),
          {},
        ),
      ).toBe(true);
      expect(
        keepsOneSystemPrompt(
          makeProvider({ providerId: "openai", endpointId: "api", modelId: "m" }),
          {},
        ),
      ).toBe(true);
    } finally {
      delete proto.keepsTurnHints;
      delete proto.ANTHROPIC_BASE_URL;
      delete proto.OPENAI_BASE_URL;
      delete proto.keep;
    }
  });
});
