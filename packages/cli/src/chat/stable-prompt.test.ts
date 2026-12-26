import type { AgentSpec, ModelProvider } from "@omega/core";
import { describe, expect, it } from "vitest";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { declareRouteBilling } from "../providers/resolve-selection.js";
import { chatAgent, type ChatOperatingEnvironment } from "./agent-runtime.js";
import {
  CHANGED_LINES_HEADING,
  ChatTurnPrompts,
  DETAILED_SECTION_HEADING,
  keepsOneSystemPrompt,
} from "./stable-prompt.js";

const awareness = {
  surface: "tui",
  registeredSlashCommands: ["/help", "/model", "/diff"],
  activeTools: ["shell", "file_read"],
  deferredTools: [],
} as const;

const composed = (
  change: Partial<ChatOperatingEnvironment> = {},
  project = "# Project instructions\n- Tools: use pnpm",
  model = "gpt-6.3-astra",
): AgentSpec =>
  chatAgent(model, [], project, {
    cwd: "/work",
    platform: "linux-x64",
    date: "2026-01-15",
    model,
    permissionMode: "default",
    browserAutonomy: "ask",
    tuiSelfAwareness: awareness as unknown as NonNullable<
      ChatOperatingEnvironment["tuiSelfAwareness"]
    >,
    tuiSelfAwarenessDetail: "compact",
    ...change,
  }).spec;

const turn = (
  prompts: ChatTurnPrompts,
  spec: AgentSpec,
  more: {
    detailed?: AgentSpec;
    note?: string;
    blocks?: string;
    historyLength?: number;
    keep?: boolean;
  } = {},
) => prompts.next({ spec, keep: true, historyLength: 2, ...more });

describe("the system prompt of a chat", () => {
  it("stays the one sent first while settings change, and the changed lines go with the turn", () => {
    const prompts = new ChatTurnPrompts();
    const first = turn(prompts, composed(), { historyLength: 0 });
    expect(first.spec.instructions).toBe(composed().instructions);
    expect(first.spec.memory?.recallPlacement).toBe("hint");
    expect(first.turnContext).toBeUndefined();

    const auto = turn(prompts, composed({ permissionMode: "auto", date: "2026-01-16" }));
    expect(auto.spec.instructions).toBe(first.spec.instructions);
    expect(auto.turnContext).toBe(
      `${CHANGED_LINES_HEADING}\n- Today's date: 2026-01-16\n- Approval posture: auto (governs which actions run without asking you)`,
    );
    // Back to the first settings: the prompt states them already.
    expect(turn(prompts, composed()).turnContext).toBeUndefined();
  });

  it("is composed again when anything else changes, and at the start of a conversation", () => {
    const changes = [
      composed({}, "# Project instructions\n- Tools: use npm"),
      composed({}, "# Project instructions"),
      composed({}, undefined, "gpt-6.1-sol"),
      composed({ replyLanguageInstruction: "Reply in German." }),
    ];
    for (const next of changes) {
      const prompts = new ChatTurnPrompts();
      turn(prompts, composed(), { historyLength: 0 });
      const changed = turn(prompts, next);
      expect(changed.spec.instructions).toBe(next.instructions);
      expect(changed.turnContext).toBeUndefined();
      expect(turn(prompts, next).spec.instructions).toBe(next.instructions);
    }
    const prompts = new ChatTurnPrompts();
    turn(prompts, composed(), { historyLength: 0 });
    const auto = composed({ permissionMode: "auto" });
    expect(turn(prompts, auto, { historyLength: 0 })).toMatchObject({
      spec: { instructions: auto.instructions },
    });
  });

  it("is composed again when the conversation got shorter, as after /compact", () => {
    const prompts = new ChatTurnPrompts();
    turn(prompts, composed(), { historyLength: 0 });
    const auto = composed({ permissionMode: "auto" });
    expect(turn(prompts, auto, { historyLength: 8 }).spec.instructions).toBe(
      composed().instructions,
    );
    const compacted = turn(prompts, auto, { historyLength: 2 });
    expect(compacted.spec.instructions).toBe(auto.instructions);
    expect(compacted.turnContext).toBeUndefined();
    expect(turn(prompts, auto, { historyLength: 4 }).turnContext).toBeUndefined();
  });

  it("sends the detailed section and the turn's note behind the message", () => {
    const prompts = new ChatTurnPrompts();
    const spec = composed();
    turn(prompts, spec, { historyLength: 0 });
    const detailed = composed({ tuiSelfAwarenessDetail: "detailed" });
    const asked = turn(prompts, spec, { detailed, note: "Earlier work: x" });
    expect(asked.spec.instructions).toBe(spec.instructions);
    expect(
      asked.turnContext?.startsWith(`${DETAILED_SECTION_HEADING}\n\n# Omega TUI Self-Awareness\n`),
    ).toBe(true);
    expect(asked.turnContext?.endsWith("\n\nEarlier work: x")).toBe(true);
    // The section is the one the composed prompt carries, whole.
    const section = asked.turnContext!.slice(
      DETAILED_SECTION_HEADING.length + 2,
      -"\n\nEarlier work: x".length,
    );
    expect(detailed.instructions).toContain(`${section}\n\n# Project instructions`);
  });

  it("states no count of recorded work, which grows with every turn", () => {
    const at = (episodes: number, records: number) => {
      const spec = composed();
      const line = `- Memory: mem=on(learn=on${episodes > 0 ? `, ep=${episodes}/dr=0(/dream)` : ""}), trajectdb=local[${records};recall=on](/trajectdb), skills=0.`;
      return { ...spec, instructions: spec.instructions.replace(/^- Memory: .*$/mu, line) };
    };
    const prompts = new ChatTurnPrompts();
    const first = turn(prompts, at(0, 0), { historyLength: 0 });
    expect(first.spec.instructions).toContain(
      "- Memory: mem=on(learn=on), trajectdb=local[recall=on](/trajectdb), skills=0.",
    );
    const later = turn(prompts, at(4, 9));
    expect(later.spec.instructions).toBe(first.spec.instructions);
    expect(later.turnContext).toBeUndefined();
  });

  it("sends the wake-up brief behind the message", () => {
    const prompts = new ChatTurnPrompts();
    const spec = composed();
    const brief = `${LIVING_BRIEF_MARKER}\n# OMEGA-MEMORY.md\n- Rename the constants`;
    turn(prompts, spec, { historyLength: 0 });
    const next = turn(prompts, { ...spec, instructions: `${spec.instructions}\n\n${brief}` });
    expect(next.spec.instructions).toBe(spec.instructions);
    expect(next.turnContext).toBe(brief);
  });

  it("leaves out the memory blocks of a turn with pinned files, so a changed block does not change it", () => {
    const prompts = new ChatTurnPrompts();
    const spec = composed();
    const withBlocks = (text: string) => ({
      ...spec,
      instructions: `${spec.instructions}\n\n${text}`,
    });
    const first = turn(prompts, withBlocks("BLOCK 1"), { blocks: "BLOCK 1", historyLength: 0 });
    const second = turn(prompts, withBlocks("BLOCK 2"), { blocks: "BLOCK 2", historyLength: 2 });
    expect(second.spec.instructions).toBe(first.spec.instructions);
    expect(first.spec.instructions).not.toContain("BLOCK");
    expect([first.turnContext, second.turnContext]).toEqual(["BLOCK 1", "BLOCK 2"]);
  });

  it("is composed for each turn on a route without the one prompt", () => {
    const prompts = new ChatTurnPrompts();
    const spec = composed();
    const detailed = composed({ tuiSelfAwarenessDetail: "detailed" });
    expect(turn(prompts, spec, { keep: false })).toEqual({ kept: false, spec });
    expect(turn(prompts, spec, { keep: false }).spec).toBe(spec);
    expect(turn(prompts, spec, { keep: false, detailed, note: "Earlier work: x" })).toEqual({
      kept: false,
      spec: { ...detailed, instructions: `${detailed.instructions}\n\nEarlier work: x` },
    });
  });
});

describe("the routes that keep one system prompt", () => {
  const provider = (route: ModelProvider["route"], keepsTurnHints = true): ModelProvider =>
    ({
      id: "m",
      supports: ["text"],
      keepsTurnHints,
      route,
      generate: async () => ({ content: "" }),
    }) as ModelProvider;
  const at = (providerId: string, endpointId = "api") => ({ providerId, endpointId, modelId: "m" });

  it("are the ones that leave a turn's text where it was shown, at any address", () => {
    const gateway = at("gateway", "chat-completions");
    declareRouteBilling(gateway, "gateway");
    for (const route of [at("anthropic"), at("openai"), at("openrouter"), gateway, undefined]) {
      expect(keepsOneSystemPrompt(provider(route))).toBe(true);
      expect(keepsOneSystemPrompt(provider(route, false))).toBe(false);
    }
    expect(keepsOneSystemPrompt(undefined)).toBe(false);
  });

  it("are the ChatGPT sign-in, and no other subscription sign-in", () => {
    const chatGpt = at("openai", "codex");
    declareRouteBilling(chatGpt, "plan");
    expect(keepsOneSystemPrompt(provider(chatGpt))).toBe(true);
    const claude = at("anthropic");
    declareRouteBilling(claude, "plan");
    expect(keepsOneSystemPrompt(provider(claude))).toBe(false);
  });
});
