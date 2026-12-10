// A run cut off before it saved a checkpoint (Run options: "Only when the run stops") has nothing to continue from:
// the story says so under its run line and offers no Continue (one build: the run bar's note, carried into the story).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { NoCheckpointsNote, noCheckpointsSaved } from "./NoCheckpointsNote.js";

const run = (over: Record<string, unknown>) => ({ status: "interrupted", policy: { durability: "exit" }, checkpoints: [], ...over }) as unknown as StudioRunView;

describe("noCheckpointsSaved", () => {
  it("is true only for an interrupted run that saved points at its end and saved none", () => {
    expect(noCheckpointsSaved(run({}))).toBe(true);
    expect(noCheckpointsSaved(run({ checkpoints: [{ id: "c1" }] }))).toBe(false);
    expect(noCheckpointsSaved(run({ policy: { durability: "sync" } }))).toBe(false);
    expect(noCheckpointsSaved(run({ policy: undefined }))).toBe(false);
    expect(noCheckpointsSaved(run({ status: "succeeded" }))).toBe(false);
    expect(noCheckpointsSaved(undefined)).toBe(false);
  });

  it("says it in one line, from a run's view as the story has it, and nothing otherwise", () => {
    expect(renderToStaticMarkup(<NoCheckpointsNote view={run({})} />)).toContain("No steps were kept (kept only when a turn stops)");
    expect(renderToStaticMarkup(<NoCheckpointsNote view={run({ checkpoints: [{ id: "c1" }] })} />)).toBe("");
  });
});
