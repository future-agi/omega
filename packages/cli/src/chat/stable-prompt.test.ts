import type { AgentSpec, ModelProvider } from "@omega/core";
import { describe, expect, it } from "vitest";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { declareRouteBilling } from "../providers/resolve-selection.js";
import { chatAgent, type ChatOperatingEnvironment } from "./agent-runtime.js";
import {
  CHANGED_LINES_HEADING,
  type ChatTurnPrompt,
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

/** What the options of the turn's run take along. */
const ofRun = ({ run }: ChatTurnPrompt) =>
  Object.getOwnPropertySymbols(run).map((key) => (run as Record<symbol, unknown>)[key])[0];
const noteOf = (prompt: ChatTurnPrompt): string =>
  (ofRun(prompt) as { readonly note: string }).note;

const turn = (
  prompts: ChatTurnPrompts,
  spec: AgentSpec,
  more: { detailed?: AgentSpec; note?: string; historyLength?: number; keep?: boolean } = {},
) => prompts.next({ spec, keep: true, historyLength: 2, ...more });

describe("the system prompt of a chat", () => {
  it("stays the one sent first while settings change, and the changed lines go with the turn", () => {
    const prompts = new ChatTurnPrompts();
    const first = turn(prompts, composed(), { historyLength: 0 });
    expect(first.spec.instructions).toBe(composed().instructions);
    expect(ofRun(first)).toEqual({ note: "", recall: true });

    const auto = turn(prompts, composed({ permissionMode: "auto", date: "2026-01-16" }));
    expect(auto.spec.instructions).toBe(first.spec.instructions);
    expect(noteOf(auto)).toBe(
      `${CHANGED_LINES_HEADING}\n- Today's date: 2026-01-16\n- Approval posture: auto (governs which actions run without asking you)`,
    );
    // Back to the first settings: the prompt states them already.
    expect(noteOf(turn(prompts, composed()))).toBe("");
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
      expect(noteOf(changed)).toBe("");
      expect(turn(prompts, next).spec.instructions).toBe(next.instructions);
    }
    const prompts = new ChatTurnPrompts();
    turn(prompts, composed(), { historyLength: 0 });
    const auto = composed({ permissionMode: "auto" });
    expect(turn(prompts, auto, { historyLength: 0 })).toMatchObject({
      spec: { instructions: auto.instructions },
    });
  });

  it("sends the detailed section and the turn's note behind the message", () => {
    const prompts = new ChatTurnPrompts();
    const spec = composed();
    turn(prompts, spec, { historyLength: 0 });
    const detailed = composed({ tuiSelfAwarenessDetail: "detailed" });
    const asked = turn(prompts, spec, { detailed, note: "Earlier work: x" });
    expect(asked.spec.instructions).toBe(spec.instructions);
    expect(
      noteOf(asked).startsWith(`${DETAILED_SECTION_HEADING}\n\n# Omega TUI Self-Awareness\n`),
    ).toBe(true);
    expect(noteOf(asked).endsWith("\n\nEarlier work: x")).toBe(true);
    // The section is the one the composed prompt carries, whole.
    const section = noteOf(asked).slice(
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
    expect(noteOf(later)).toBe("");
  });

  it("sends the wake-up brief behind the message", () => {
    const prompts = new ChatTurnPrompts();
    const spec = composed();
    const brief = `${LIVING_BRIEF_MARKER}\n# OMEGA-MEMORY.md\n- Rename the constants`;
    turn(prompts, spec, { historyLength: 0 });
    const next = turn(prompts, { ...spec, instructions: `${spec.instructions}\n\n${brief}` });
    expect(next.spec.instructions).toBe(spec.instructions);
    expect(noteOf(next)).toBe(brief);
  });

  it("is composed for each turn on a route without the one prompt", () => {
    const prompts = new ChatTurnPrompts();
    const spec = composed();
    const detailed = composed({ tuiSelfAwarenessDetail: "detailed" });
    expect(turn(prompts, spec, { keep: false })).toEqual({ spec, run: {} });
    expect(turn(prompts, spec, { keep: false }).spec).toBe(spec);
    expect(turn(prompts, spec, { keep: false, detailed, note: "Earlier work: x" })).toEqual({
      spec: { ...detailed, instructions: `${detailed.instructions}\n\nEarlier work: x` },
      run: {},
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

  it("are Anthropic and OpenAI with an API key at their own address", () => {
    expect(keepsOneSystemPrompt(provider(at("anthropic")), {})).toBe(true);
    expect(keepsOneSystemPrompt(provider(at("openai")), {})).toBe(true);
    expect(
      keepsOneSystemPrompt(provider(at("anthropic")), { ANTHROPIC_BASE_URL: "http://localhost:1" }),
    ).toBe(false);
    expect(
      keepsOneSystemPrompt(provider(at("openai")), { OPENAI_BASE_URL: "http://localhost:1/v1" }),
    ).toBe(false);
    expect(keepsOneSystemPrompt(provider(at("openai"), false), {})).toBe(false);
    expect(keepsOneSystemPrompt(provider(at("openrouter")), {})).toBe(false);
    expect(keepsOneSystemPrompt(provider(undefined), {})).toBe(false);
    expect(keepsOneSystemPrompt(undefined, {})).toBe(false);
  });

  it("are the ChatGPT sign-in, and no other subscription sign-in", () => {
    const chatGpt = at("openai", "codex");
    declareRouteBilling(chatGpt, "plan");
    expect(keepsOneSystemPrompt(provider(chatGpt), {})).toBe(true);
    const claude = at("anthropic");
    declareRouteBilling(claude, "plan");
    expect(keepsOneSystemPrompt(provider(claude), {})).toBe(false);
  });
});
