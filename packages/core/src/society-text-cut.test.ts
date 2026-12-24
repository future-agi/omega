import { describe, expect, it } from "vitest";
import { renderSocietyChildHandoffs } from "./society-child-handoff.js";
import { renderSocietyDebateBlock } from "./society-debate.js";
import { projectSemanticGoal } from "./semantic-goal.js";
import { clipArtifactWithMarker } from "./society-runtime.js";
import { textEnd, textStart } from "./society-text-cut.js";

const FACE = "\u{1F600}";
/** Half a character: the first unit of a pair without its second, or the second without its first. */
const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("the texts a society sends to a model are cut between whole characters", () => {
  it("cuts a start and an end, and leaves a text that fits as it is", () => {
    expect(textStart(`a${FACE}b`, 2)).toBe("a");
    expect(textStart(`a${FACE}b`, 3)).toBe(`a${FACE}`);
    expect(textStart(`a${FACE}`, 3)).toBe(`a${FACE}`);
    expect(textStart("abc", 0)).toBe("");
    expect(textStart("abc", 9)).toBe("abc");
    expect(textEnd(`a${FACE}b`, 2)).toBe("b");
    expect(textEnd(`a${FACE}b`, 3)).toBe(`${FACE}b`);
    expect(textEnd("abc", 0)).toBe("");
    expect(textEnd("abc", 9)).toBe("abc");
  });

  // Two lengths before the emoji: one of the two would be cut inside a pair.
  it.each(["", "x"])("in a hand-off, a debate and a dependency's result (%j first)", (before) => {
    const long = `${before}${FACE.repeat(20_000)}`;
    const handoff = renderSocietyChildHandoffs([
      {
        runId: "r",
        nodeId: "n",
        goal: long,
        successCriteria: [long],
        runStatus: "completed",
        succeeded: true,
        terminationReason: "done",
        artifact: long,
      },
    ]);
    const data = JSON.parse(handoff.slice(handoff.indexOf("{"))) as {
      children: { artifact: { text: string; omittedCharacters: number } }[];
    };
    const { text, omittedCharacters } = data.children[0]!.artifact;
    expect(text.length + omittedCharacters).toBe(long.length);
    // JSON.stringify writes half a character as an escape.
    expect(handoff).not.toMatch(/\\ud[89a-f]/iu);
    // The goal a long member prompt gives its context, whose head and tail are cut each on their own.
    const goal = projectSemanticGoal(long);
    expect(goal).toContain("goal truncated");
    expect(goal).not.toMatch(HALF);
    expect(clipArtifactWithMarker(long, 2_400)).not.toMatch(HALF);
    expect(clipArtifactWithMarker(long, 2_401)).not.toMatch(HALF);
    expect(
      renderSocietyDebateBlock({
        round: 2,
        rounds: 2,
        debaters: ["a", "b"],
        previousAnswer: long,
        peerAnswers: [{ memberId: "b", answer: long }],
      } as unknown as Parameters<typeof renderSocietyDebateBlock>[0]),
    ).not.toMatch(HALF);
  });
});
