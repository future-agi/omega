import type { AgentSpec, ModelProvider, OmegaRuntime, RunInput, RunOutput } from "@omega/core";
import { describe, expect, it } from "vitest";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { keepPromptAcrossResumes, resumableTurn } from "./resumable-turn.js";

const brief = `${LIVING_BRIEF_MARKER}\n# Brief\n- done yesterday`;
const spec = {
  id: "chat",
  name: "Chat",
  instructions: `You are Omega.\n\n${brief}`,
  model: "m",
  memory: { enabled: true, scopes: ["session"] },
} as unknown as AgentSpec;
const input = { input: "Go on.", sessionId: "s" } as RunInput;

describe("resumableTurn", () => {
  it("moves the brief and the recalled memory behind the message", () => {
    const turn = resumableTurn(spec, input, "A note.");
    expect(turn.spec.instructions).toBe("You are Omega.");
    expect(turn.run[Symbol.for("omega.runtime.of-this-run") as never]).toEqual({
      note: `${brief}\n\nA note.`,
      recall: true,
    });
    expect(turn.turnContext).toBe(`${brief}\n\nA note.`);
    expect(turn.input).toBe(input);
  });

  it("leaves what stands behind the brief, such as the form of the answer, in the prompt", () => {
    const form = "Answer with JSON.\n\nSchema: {}";
    const instructions = `You are Omega.\n\n${brief}\n\n\n${form}`;
    const turn = resumableTurn({ ...spec, instructions }, input, undefined);
    expect(turn.spec.instructions).toBe(`You are Omega.\n\n${form}`);
    expect(turn.turnContext).toBe(`${brief}\n`);
  });

  it("takes the turn's own text out of the history, and leaves the conversation as it is", () => {
    const question = { role: "user" as const, content: "Before?" };
    const moved = {
      role: "system" as const,
      content: "Counters: 7",
      metadata: { omegaTurnHint: true, omegaSyntheticTurn: "turn-context" },
    };
    const turn = resumableTurn(spec, { ...input, history: [question, moved] }, undefined);
    expect(turn.input.history).toEqual([question]);
    expect(turn.turnContext).toBe(`Counters: 7\n\n${brief}`);
  });

  it("has no turn context when nothing belongs to the turn", () => {
    expect(resumableTurn({ ...spec, instructions: "Plain." }, input, undefined)).not.toHaveProperty(
      "turnContext",
    );
  });
});

describe("keepPromptAcrossResumes", () => {
  const seen: AgentSpec[] = [];
  const runtime = (): OmegaRuntime =>
    ({
      run: async (agent: AgentSpec) => {
        seen.push(agent);
        return {} as RunOutput;
      },
    }) as unknown as OmegaRuntime;
  const keeps = { id: "p", keepsTurnHints: true } as unknown as ModelProvider;
  const drops = { id: "p" } as unknown as ModelProvider;

  it.each([
    ["the chat agent, where hints are kept", keeps, "chat", "You are Omega."],
    ["the chat agent, on any other route", drops, "chat", spec.instructions],
    ["another agent", keeps, "helper", spec.instructions],
  ])("%s", async (_name, provider, agentId, instructions) => {
    const wrapped = runtime();
    keepPromptAcrossResumes(wrapped, "chat", () => provider);
    await wrapped.run({ ...spec, id: agentId }, input);
    expect(seen.at(-1)?.instructions).toBe(instructions);
  });
});
