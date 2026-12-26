import { describe, expect, it } from "vitest";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createOperatorControlSlashCommands } from "./operator-controls-surface.js";
import type { ChatEffortRoute } from "./model-effort-profile.js";

// `/effort` and `/fast` with the session's model known: the levels are the model's own, a level it lacks falls
// back visibly and is remembered per model, and `/fast` drives the route's fast tier without touching effort.

function harness(initial: ChatEffortRoute, personTyped = true) {
  const buffer: string[] = [];
  const state = createDefaultChatOperatorState();
  let route: ChatEffortRoute = initial;
  const commands = createOperatorControlSlashCommands({
    io: {
      stdout: {
        write: (value: string) => {
          buffer.push(value);
          return true;
        },
      },
      personTyped,
    },
    json: false,
    rich: true,
    state,
    getEffortRoute: () => route,
  });
  return {
    state,
    switchTo(next: ChatEffortRoute) {
      route = next;
    },
    run(line: string): string {
      const before = buffer.length;
      const token = line.trim().split(/\s+/, 1)[0] ?? "";
      const command = commands.find(
        (candidate): candidate is ChatSlashCommand<unknown> => candidate.name === token,
      );
      if (command === undefined) throw new Error(`No command for ${line}`);
      void command.run(line, {});
      return buffer.slice(before).join("");
    },
  };
}

const opus46: ChatEffortRoute = { model: "claude-opus-4-6", vendor: "anthropic" };
const opus55: ChatEffortRoute = { model: "claude-opus-5-5", vendor: "anthropic" };
const gpt4o: ChatEffortRoute = { model: "gpt-4o", vendor: "openai", authMode: "apiKey" };

describe("/effort with the model known", () => {
  it("bare /effort shows only the model's levels, the one in use bracketed", () => {
    const h = harness(opus46);
    const card = h.run("/effort");
    expect(card).toContain("effort · claude-opus-4-6");
    expect(card).toContain("low · [medium] · high · max");
    expect(card).not.toContain("xhigh");
  });

  it("a level the model lacks falls back visibly to its closest lower level, and is remembered for that model", () => {
    const h = harness(opus46);
    expect(h.run("/effort xhigh")).toContain(
      "claude-opus-4-6 has no xhigh: using high, its closest lower level (it offers low, medium, high, max).",
    );
    expect(h.state.effort).toBe("xhigh");
    expect(h.state.effortByModel).toEqual({ "claude-opus-4-6": "high" });
    // On a model that takes xhigh, the session level carries as asked.
    h.switchTo(opus55);
    expect(h.run("/effort")).toContain("[xhigh]");
    // Each model keeps its own level.
    h.run("/effort max");
    h.switchTo(opus46);
    expect(h.run("/effort")).toContain("low · medium · [high] · max");
    h.switchTo(opus55);
    expect(h.run("/effort")).toContain("· [max]");
  });

  it("max is a real level where the model takes it", () => {
    const h = harness(opus55);
    expect(h.run("/effort max")).toContain(
      "effort max on claude-opus-5-5 (for this model, until you close this chat).",
    );
    const json = JSON.parse(h.run("/effort --json")) as { effort: Record<string, unknown> };
    expect(json.effort).toMatchObject({
      effort: "max",
      effectiveEffort: "max",
      model: "claude-opus-5-5",
      levels: ["low", "medium", "high", "xhigh", "max"],
      fast: "off",
    });
  });

  it("says how long the level lasts, and a script reads the words of 1.9.0", () => {
    const typed = harness(opus55);
    typed.run("/effort high");
    expect(typed.run("/effort")).toContain("high in use · for this model, until you close this chat");
    const script = harness(opus55, false);
    expect(script.run("/effort high")).toContain(
      "effort high on claude-opus-5-5 (remembered for this model).",
    );
    expect(script.run("/effort")).toContain("high in use · remembered for this model");
  });

  it("/effort off is kept and reported instead of being remapped to low", () => {
    const h = harness(opus55);
    expect(h.run("/effort off")).toContain("reasoning off on claude-opus-5-5 (no effort is sent).");
    expect(h.state.effort).toBe("off");
    expect(h.state.effortByModel).toEqual({ "claude-opus-5-5": "off" });
    expect(h.run("/effort")).toContain("reasoning off: no effort is sent to claude-opus-5-5");
  });

  it("a model with no effort setting says so, and keeps the level for reasoning models", () => {
    const h = harness(gpt4o);
    expect(h.run("/effort")).toContain("gpt-4o takes no reasoning-effort setting.");
    expect(h.run("/effort high")).toContain(
      "gpt-4o takes no reasoning-effort setting. high is kept for reasoning models.",
    );
    expect(h.state.effortByModel).toBeUndefined();
    const json = JSON.parse(h.run("/effort --json")) as { effort: Record<string, unknown> };
    expect(json.effort).toMatchObject({ effectiveEffort: "none", levels: [] });
  });
});

describe("/fast with the model known", () => {
  it("on a route with a fast tier, toggles the tier and leaves the effort level alone", () => {
    const h = harness(opus55);
    h.run("/effort high");
    expect(h.run("/fast on")).toContain(
      "fast mode on for claude-opus-5-5: up to 2.5x faster output at 2x the token price, on its own rate limit.",
    );
    expect(h.state).toMatchObject({ fastTier: true, fastMode: false, effort: "high" });
    expect(h.run("/fast")).toContain(
      "fast mode off for claude-opus-5-5: standard speed and price.",
    );
    expect(h.state.fastTier).toBe(false);
    const status = JSON.parse(h.run("/fast status --json")) as { fast: Record<string, unknown> };
    expect(status.fast).toMatchObject({
      command: "/fast status",
      status: "off",
      effectiveEffort: "high",
      fastTier: { label: "fast mode", on: false, source: "operator" },
    });
  });

  it("the /effort menu's fast row toggles the tier where there is one", () => {
    const h = harness(opus55);
    expect(h.run("/effort fast")).toContain("fast mode on for claude-opus-5-5");
    expect(h.state.fastTier).toBe(true);
    expect(h.state.effort).toBe("medium");
  });

  it("on a route without a fast tier, keeps the low-effort steering and says that is what it did", () => {
    const h = harness(opus46);
    h.run("/effort high");
    expect(h.run("/fast on")).toContain(
      "claude-opus-4-6 has no fast tier, so fast mode lowers reasoning effort to low instead. /fast off restores it. For the fast tier: /model claude-opus-5-5 or claude-fable-5-2, then /fast on.",
    );
    expect(h.state).toMatchObject({ fastMode: true, effort: "low", fastSteering: true });
    // Steering wins over the level this model remembers, while it is on.
    expect(h.run("/effort")).toContain("[low] · medium · high · max");
    expect(h.run("/fast off")).toContain("fast mode off: effort back to high.");
    expect(h.state).toMatchObject({ fastMode: false, effort: "high" });
    expect(h.run("/effort")).toContain("low · medium · [high] · max");
    expect(h.state.fastTier).toBeUndefined();
  });

  it("names the models with a fast tier only at the vendor's own API, and each of them has it", () => {
    const named = /\/model (\S+) or (\S+), then/.exec(harness(opus46).run("/fast on")) ?? [];
    for (const model of named.slice(1))
      expect(harness({ ...opus46, model }).run("/fast on")).toContain(`fast mode on for ${model}`);
    expect(named).toHaveLength(3);
    // Who follows the advice gets the effort back that stood in for the tier.
    const h = harness(opus46);
    h.run("/effort high");
    h.run("/fast on");
    h.switchTo(opus55);
    h.run("/fast on");
    expect(h.state).toMatchObject({ fastTier: true, fastMode: false, effort: "high" });
    for (const route of [
      { ...opus46, customBaseUrl: true },
      { ...opus46, vendor: "openrouter" },
    ])
      expect(harness(route).run("/fast on")).not.toContain("/model");
  });

  it("OpenAI's API runs at the standard tier until the operator turns priority on", () => {
    const h = harness({ model: "gpt-5.5", vendor: "openai", authMode: "apiKey" });
    const status = JSON.parse(h.run("/fast status --json")) as { fast: Record<string, unknown> };
    expect(status.fast).toMatchObject({
      status: "off",
      fastTier: { label: "priority processing", on: false, source: "route-default" },
    });
    expect(h.state.fastTier).toBeUndefined();
    expect(h.run("/fast on")).toContain("priority processing");
    expect(h.state.fastTier).toBe(true);
    expect(h.run("/fast off")).toContain(
      "priority processing off for gpt-5.5: standard speed and price.",
    );
  });
});
