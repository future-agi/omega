import { describe, expect, it } from "vitest";
import { recallResultsFor, resolveMemoryOptions } from "./memory-options.js";
import type { OmegaAgentMemoryOptions } from "./types.js";

const COUNT = "How many different doctors did I visit?";
const TIME = "When did Melanie paint a sunrise?";

describe("host-owned answerFromRecalledEvidence option", () => {
  it.each([{}, { answerFromRecalledEvidence: false }])("keeps five recall results with %j", (option) => {
    const memory = resolveMemoryOptions({ scope: "project", auto: true, ...option })!;
    expect(memory.perIntentRecall).not.toBe(true);
    for (const query of [COUNT, TIME]) expect(recallResultsFor(memory, query)).toBe(5);
  });

  it.each([false, true])("exposes and serializes %s on the public harness options", (answerFromRecalledEvidence) => {
    const options: OmegaAgentMemoryOptions = { scope: "project", auto: true, answerFromRecalledEvidence };
    const restored: OmegaAgentMemoryOptions = JSON.parse(JSON.stringify(options));
    expect(restored.answerFromRecalledEvidence).toBe(answerFromRecalledEvidence);
    expect(recallResultsFor(resolveMemoryOptions(restored)!, COUNT)).toBe(answerFromRecalledEvidence ? 30 : 5);
  });

  it("enables the wider window with one host option", () => {
    const options: OmegaAgentMemoryOptions = { scope: "project", auto: true, answerFromRecalledEvidence: true };
    const memory = resolveMemoryOptions(options)!;
    for (const query of [COUNT, TIME]) expect(recallResultsFor(memory, query)).toBe(30);
    expect(recallResultsFor(memory, "Melanie realised something important")).toBe(5);
  });

  it("preserves an explicit maxRecallResults in the opted-in arm", () => {
    const memory = resolveMemoryOptions({ scope: "project", auto: true, answerFromRecalledEvidence: true, maxRecallResults: 7 })!;
    expect(recallResultsFor(memory, COUNT)).toBe(7);
  });
});
