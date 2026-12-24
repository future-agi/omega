import { InMemoryMemoryStore, type MemoryStore, type Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { readGettingStartedProgress } from "./getting-started-progress.js";
import { rememberVerifiedUserFact } from "./memory-operator.js";
import { buildReviewPrompt } from "./prompt-workflow-surface.js";
import { failedTurnMessage } from "./turn-checkpoint.js";
import { unfinishedTurnSteps } from "./unfinished-turn-steps.js";

const SCOPE = { projectId: "project", sessionId: "session", agentId: "omega-chat" };
const NOTHING = { team: false, review: false, lessons: false };
const REVIEW: Message = { role: "user", content: buildReviewPrompt("the diff") };
const ANSWER: Message = { role: "assistant", content: "No findings." };

const read = (
  history: readonly Message[],
  more: {
    readonly tasks?: readonly { readonly status: string }[];
    readonly memory?: MemoryStore;
  } = {},
) =>
  readGettingStartedProgress({
    history,
    backgroundTasks: more.tasks ?? [],
    memory: more.memory,
    scope: SCOPE,
  });

describe("getting-started progress", () => {
  it("is empty in a new chat and after an ordinary question about reviews", async () => {
    expect(await read([])).toEqual(NOTHING);
    expect(await read([{ role: "user", content: "How does /review work?" }, ANSWER])).toEqual(
      NOTHING,
    );
  });

  it("counts an answered /review", async () => {
    expect(await read([REVIEW, ANSWER])).toEqual({ ...NOTHING, review: true });
  });

  it("does not count a review that waits, failed or was cut off, and counts the next answered one", async () => {
    const failed = failedTurnMessage({
      error: "400 bad request",
      partialText: "",
      toolCalls: [],
      toolResults: [],
      outputs: [],
    } as unknown as Parameters<typeof failedTurnMessage>[0]);
    const cutOff: Message = {
      role: "system",
      content: "[the assistant reply above was cut off \u2014 the user stopped the turn]",
    };
    expect(await read([REVIEW])).toEqual(NOTHING);
    expect(await read([REVIEW, failed])).toEqual(NOTHING);
    expect(await read([REVIEW, ANSWER, cutOff])).toEqual(NOTHING);
    const steps = unfinishedTurnSteps(
      [{ id: "a", name: "send_mail", arguments: { to: "ann@shop.test" } }],
      [{ id: "a", ok: true, content: "Sent." }],
    );
    expect(steps).toHaveLength(1);
    expect(await read([REVIEW, ...steps])).toEqual(NOTHING);
    expect(await read([REVIEW, ANSWER, cutOff, ...steps])).toEqual(NOTHING);
    expect(await read([REVIEW, REVIEW, ANSWER])).toEqual({ ...NOTHING, review: true });
  });

  it("counts an answered /delegate and a finished background lane, not a running or failed one", async () => {
    expect(
      await read([{ role: "user", content: "[delegated to tutor] explain closures" }, ANSWER]),
    ).toEqual({ ...NOTHING, team: true });
    expect(await read([], { tasks: [{ status: "running" }, { status: "failed" }] })).toEqual(
      NOTHING,
    );
    expect(await read([], { tasks: [{ status: "failed" }, { status: "done" }] })).toEqual({
      ...NOTHING,
      team: true,
    });
  });

  it("counts a fact saved with /remember, and leaves the row open when memory cannot be read", async () => {
    const memory = new InMemoryMemoryStore();
    expect(await read([], { memory })).toEqual(NOTHING);
    await rememberVerifiedUserFact(memory, "The release day is Tuesday.", SCOPE, "/remember");
    expect(await read([], { memory })).toEqual({ ...NOTHING, lessons: true });
    const broken = {
      list: async () => {
        throw new Error("locked");
      },
    } as unknown as MemoryStore;
    expect(await read([], { memory: broken })).toEqual(NOTHING);
  });
});
