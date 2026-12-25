/** A memory that another program holds: the person reads the file, since when, by whom and the way out. The error's message has none of it. */
import { InMemoryDurableRunStore, type MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { boundaryRefusalDetailLines } from "../boundary-refusal-details.js";
import { memoryWriteFailureReason, saveFailureReason } from "./save-failure.js";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";

const START =
  "Timed out waiting for the memory dispatch lease; refusing to dispatch or write without it.";
const HELD =
  "file '/data/.omega/memory.json.selection-dispatch.lock' has been held since 2026-12-24T08:41:03Z by process 17, which cannot be seen from here " +
  "(another container or computer, or before a restart). If a second try says the same and no Omega program uses this memory any more, here or elsewhere, delete that file";
const refusal = (heldLease = `The ${HELD}.`) =>
  Object.assign(new Error(START), { code: "MEMORY_LOCK_TIMEOUT", details: { heldLease } });
const BUSY = "Several programs save to this memory in turn: try again.";

describe("a memory that another program holds", () => {
  it("is named on the line after the error of a command", () => {
    expect(boundaryRefusalDetailLines(refusal())).toBe(`  The ${HELD}.\n`);
    expect(boundaryRefusalDetailLines(refusal(BUSY))).toBe(`  ${BUSY}\n`);
    const odd = boundaryRefusalDetailLines(refusal("The file '/a\u001b[31m\u0007b' has been held"));
    expect(odd).toMatch(/^ {2}The file '\/a *b' has been held\n$/u); // no control character reaches the terminal
  });

  it("is named in the chat, from the error and from the trace event of the run", () => {
    expect(saveFailureReason(refusal())).toBe(`the ${HELD}`);
    const events = (more: object) => [{ data: { scope: "workspace", error: START, ...more } }];
    expect(memoryWriteFailureReason(events({ heldLease: `The ${HELD}.` }))).toBe(`the ${HELD}`);
    expect(memoryWriteFailureReason(events({ heldLease: BUSY }))).toBe("the project is busy");
    expect(memoryWriteFailureReason(events({}))).toBe("the project is busy");
  });

  it.each([
    ["nobody gives it back", `The ${HELD}.`, `the ${HELD}`],
    ["programs save in turn", BUSY, "the project is busy"],
  ])(
    "is named after a chat turn that could not be kept, when %s",
    async (_when, heldLease, reason) => {
      const sessionStore = new InMemoryDurableRunStore();
      const agent = { id: "a", name: "A", model: "mock", instructions: "Help." };
      const { id } = await sessionStore.create({
        agent,
        input: { input: "hi", sessionId: "s", workspaceId: "w" },
        metadata: { chatSessionId: "s" },
      });
      const memory = {
        put: async () => {
          throw refusal(heldLease);
        },
        list: async () => [],
        search: async () => [],
        delete: async () => false,
      } as unknown as MemoryStore;
      const turn = await checkpointCompletedTurn({
        history: [],
        sessionStore,
        sessionRecordId: id,
        memory,
        agentId: "a",
        projectId: "w",
        sessionId: "s",
        runId: "r",
        transcriptUserContent: "The office is in Pune.",
        userInputForMemory: "The office is in Pune.",
        assistantContent: "Noted.",
      });
      expect(turn.memoryRecorded).toBe(false);
      expect(turn.memoryWarning).toBe(`not saved to project memory: ${reason}`);
    },
  );
});
