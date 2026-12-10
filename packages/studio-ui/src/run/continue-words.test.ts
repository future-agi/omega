// Continue's native-state refusals read as plain sentences; every other refusal keeps the server's own message.
import { StudioClientError } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { continueRefusalWords, continueWithWords } from "./continue-words.js";

const uncertain = new StudioClientError(409, "invalid_run", "This native state edit has an uncertain outcome; Continue cannot replay update_state. Read native history before another edit.",
  { refusal: "bridge_state_edit_uncertain" });

describe("continue refusal words", () => {
  it("says an uncertain native state edit may or may not have applied, and to read the history first", () => {
    const words = continueRefusalWords(uncertain)!;
    expect(words).toMatch(/may or may not have applied/);
    expect(words).toMatch(/history/);
    expect(words).not.toMatch(/update_state/);
  });

  it("leaves the unsupported continuation as the server says it: Studio answers it as checkpoint_not_forkable", () => {
    // state_edit_continue_unsupported is the agent process's own code; Studio's bridge client turns it into
    // 409 checkpoint_not_forkable (studio-adapter-bridge events.ts), so the page never sees it and words nothing for it.
    expect(continueRefusalWords(new StudioClientError(409, "state_edit_continue_unsupported", "raw"))).toBeUndefined();
    expect(continueRefusalWords(new StudioClientError(409, "checkpoint_not_forkable", "The agent's process does not support replaying this checkpoint"))).toBeUndefined();
  });

  it("keys on details.refusal, never on invalid_run alone", () => {
    expect(continueRefusalWords(new StudioClientError(409, "invalid_run", "Run r is at checkpoint c2, not c1; reload it before continuing."))).toBeUndefined();
    expect(continueRefusalWords(new StudioClientError(409, "invalid_run", "x", { refusal: "something_else" }))).toBeUndefined();
    expect(continueRefusalWords(new StudioClientError(409, "invalid_run", "x", { status: "running" }))).toBeUndefined();
  });

  it("reads details as own data only", () => {
    const inherited = new StudioClientError(409, "invalid_run", "x", Object.create({ refusal: "bridge_state_edit_uncertain" }) as Record<string, unknown>);
    expect(continueRefusalWords(inherited)).toBeUndefined();
  });

  it("leaves other errors, other statuses and non-errors as they are", () => {
    expect(continueRefusalWords(new Error("boom"))).toBeUndefined();
    expect(continueRefusalWords(new StudioClientError(500, "state_edit_continue_unsupported", "x"))).toBeUndefined();
    expect(continueRefusalWords("text")).toBeUndefined();
    expect(continueRefusalWords(undefined)).toBeUndefined();
  });

  it("continueWithWords rethrows a worded refusal as a plain message and passes every other failure through unchanged", async () => {
    await expect(continueWithWords(async () => { throw uncertain; })).rejects.toThrow(/may or may not have applied/);
    const other = new StudioClientError(409, "invalid_run", "Run r stopped before its first checkpoint");
    await expect(continueWithWords(async () => { throw other; })).rejects.toBe(other);
    await expect(continueWithWords(async () => undefined)).resolves.toBeUndefined();
  });
});
