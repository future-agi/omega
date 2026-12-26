import {
  type ActionEpisode,
  distillProceduralPlaybook,
  type JsonObject,
  type MemorySearchResult,
  type Message,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { playbooksIn, turnsNotIn } from "./said-in.js";
import { searchFactsOfTurn } from "./turn-recall-query.js";

const said = (content: Message["content"]): Message => ({ role: "user", content });
const answered = (content: string): Message => ({ role: "assistant", content });
const hit = (metadata: JsonObject, content = "The staging server is heron.") => ({
  record: { content, metadata, tags: ["user-fact"] },
});

describe("what memory found and the chat says already", () => {
  it("is a past turn, which says more when it changed, learned or failed in something", () => {
    const long = `Look at the shelf ${"and at the box beside it ".repeat(12)}`;
    const turn = (goal: string, more = {}) => ({
      record: { goal, status: "completed" as const, filesChanged: [], lessons: [], ...more },
    });
    const history = [said(long), answered("Seen."), said("Go on.")];
    const [whole, cut, short, other] = [long, long.slice(0, 200), "Go on.", "Go on, please."].map(
      (goal) => turn(goal),
    );
    const more = [
      { filesChanged: ["a.md"] },
      { lessons: ["Ask first."] },
      { status: "failed" },
    ].map((one) => turn(long, one));
    const turns = [whole, cut, short, other, ...more].filter((one) => one !== undefined);
    expect(turnsNotIn(history, turns)).toEqual([other, ...more]);
    expect(turnsNotIn([], turns)).toEqual(turns);
  });

  it("can be a playbook of a turn of the chat, which is left out unless it says what to avoid", () => {
    const [goal, resolution] = ["Move the shelf to the window.", "It stands at the window now."];
    const step = { tool: "move", status: "ok" as const, stepIndex: 0, touchedFiles: [] };
    const playbookOf = (errors: { message: string; tool: string }[]) => {
      const episode = { goal, resolution, errors, actions: [step], tags: [], touchedFiles: [] };
      const playbook = distillProceduralPlaybook([
        {
          ...episode,
          ...{ episodeId: "e", outcome: "success", outcomeScore: 1, finishedAt: "2026-12-26" },
        } as unknown as ActionEpisode,
      ]);
      return hit({ ingest: { omegaLiving: { kind: "procedural_playbook", playbook } } } as never);
    };
    const history = [said(goal), answered(resolution)];
    const nailed = playbookOf([{ message: "it is nailed to the wall", tool: "move" }]);
    const isOf = (playbook: unknown, talk: readonly Message[]) =>
      playbooksIn(talk)(playbook as never);
    expect(isOf(playbookOf([]), history)).toBe(true);
    expect(isOf(playbookOf([]), history.slice(1))).toBe(false);
    expect(isOf(nailed, history)).toBe(false);
  });

  it("is never a saved fact: it can say more than the messages it was made of", async () => {
    const history = [said("Hi."), said("My sister comes next Friday."), said("yes")];
    const fact = hit({}, "The person's sister comes on Friday, 2 January 2027.");
    const found = await searchFactsOfTurn(
      async () => [fact] as unknown as MemorySearchResult[],
      "On which date does my sister come to see me?",
      history,
      () => true,
    );
    expect(found).toEqual([fact]);
  });
});
