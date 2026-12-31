// Which agent runs of an attempt get the effort the run was started with: every agent the entry runs itself, and a helper that
// one of them asks only on a model that takes an effort.
import { readFileSync } from "node:fs";
import type { OmegaRuntime } from "@omega/core";
import { describe, expect, it } from "vitest";
import { takesReasoningEffort } from "./effort-models.js";
import { tapStudioRunEffort, withStudioRunEffort } from "./run-effort.js";

type Run = OmegaRuntime["run"];
const agent = (id: string, model: string) => ({ id, model }) as unknown as Parameters<Run>[0];

/** A runtime whose agents ask their helpers through the same `run`, as core's do. */
function runtimeOf(helpers: Record<string, ReturnType<typeof agent>[]>) {
  const seen: [string, unknown][] = [];
  const runtime = {
    run: (async (spec, _input, options = {}) => {
      seen.push([spec.id, options.modelSettings]);
      await Promise.resolve();
      for (const helper of helpers[spec.id] ?? []) await runtime.run(helper, "help");
      return {} as Awaited<ReturnType<Run>>;
    }) as Run,
  };
  tapStudioRunEffort(runtime);
  return { runtime, seen };
}
const HIGH = { studioReasoningEffort: "high" };

describe("the effort of a run", () => {
  it("reaches every agent the entry runs itself, whatever its model, over its other settings", async () => {
    const { runtime, seen } = runtimeOf({});
    await withStudioRunEffort(HIGH, async () => {
      await runtime.run(agent("first", "anthropic:claude-opus-4-6"), "hi", {
        modelSettings: { temperature: 0.2 },
      });
      await runtime.run(agent("second", "mistral:mistral-large"), "hi");
    });
    expect(seen).toEqual([
      ["first", { temperature: 0.2, reasoningEffort: "high" }],
      ["second", { reasoningEffort: "high" }],
    ]);
  });

  it("reaches a helper only on a model that takes one, also a helper's helper, and the next agent of the entry again", async () => {
    const { runtime, seen } = runtimeOf({
      lead: [agent("old", "anthropic:claude-haiku-4-5"), agent("new", "google:gemini-2.5-pro")],
      old: [agent("deep", "anthropic:claude-sonnet-5-6"), agent("other", "mistral:mistral-large")],
    });
    await withStudioRunEffort(HIGH, async () => {
      await runtime.run(agent("lead", "anthropic:claude-opus-4-6"), "hi");
      await runtime.run(agent("next", "anthropic:claude-haiku-4-5"), "hi");
    });
    const effort = { reasoningEffort: "high" };
    expect(seen).toEqual([
      ["lead", effort],
      ["old", undefined],
      ["deep", effort],
      ["other", undefined],
      ["new", effort],
      ["next", effort],
    ]);
  });

  it("changes nothing for a run started without one", async () => {
    const { runtime, seen } = runtimeOf({ lead: [agent("old", "anthropic:claude-haiku-4-5")] });
    await withStudioRunEffort({}, () =>
      runtime.run(agent("lead", "anthropic:claude-opus-4-6"), "hi"),
    );
    expect(seen).toEqual([
      ["lead", undefined],
      ["old", undefined],
    ]);
  });
});

it("knows the same models as the page, which offers the choice", () => {
  const rule = (file: string) =>
    /TAKES_EFFORT =\s*(\/\^.*\/);/.exec(readFileSync(new URL(file, import.meta.url), "utf8"))?.[1];
  expect(rule("./effort-models.ts")).toBeDefined();
  expect(rule("./effort-models.ts")).toBe(
    rule("../../../studio-ui/src/run-options/run-options.ts"),
  );
  expect(
    ["anthropic:claude-opus-4-6", "anthropic:claude-haiku-4-5"].map(takesReasoningEffort),
  ).toEqual([true, false]);
});
