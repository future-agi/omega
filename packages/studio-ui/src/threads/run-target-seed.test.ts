import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import { expect, it } from "vitest";
import { entryRunBody, startEntryRun } from "./run-target.js";

const busy = new StudioClientError(409, "thread_busy", "fromThreadState needs an idle thread; wait for its running or queued turns to finish", { threadId: "t" });
const failing = (error: Error) => ({ runOnThread: async () => { throw error; } }) as unknown as StudioClient;

it("a conversation's run sends fromThreadState, and a refused one says why in plain words", async () => {
  expect(entryRunBody("e", "hi", { kind: "thread", threadId: "t" }, { fromThreadState: true })).toEqual({ input: "hi", fromThreadState: true });
  expect(Object.hasOwn(entryRunBody("e", "hi", { kind: "new-thread" }, { fromThreadState: true }), "fromThreadState")).toBe(false);
  expect(Object.hasOwn(entryRunBody("e", "hi", { kind: "stateless" }, { fromThreadState: true }), "fromThreadState")).toBe(false);
  await expect(startEntryRun(failing(busy), "e", "hi", { kind: "thread", threadId: "t" }, { fromThreadState: true })).rejects.toThrow(/still running a turn/);
  await expect(startEntryRun(failing(busy), "e", "hi", { kind: "thread", threadId: "t" }, {})).rejects.toThrow(/needs an idle thread/);
  const noState = new StudioClientError(409, "invalid_run", "The thread's newest run has no checkpoint node state to seed from", { threadId: "t", runId: "r1" });
  await expect(startEntryRun(failing(noState), "e", "hi", { kind: "thread", threadId: "t" }, { fromThreadState: true })).rejects.toThrow(/saved no step results/);
});
