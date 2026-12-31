// A first message from Graph that the server refuses leaves no empty conversation behind, and the refusal is what is said.
import { expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import { startEntryRun, type RunTarget } from "./run-target.js";

const refusal = new StudioClientError(404, "preset_not_found", "No preset has the id x");
function api(error: unknown, runCount = 0) {
  const left = new Set<string>();
  const calls = {
    createThread: vi.fn(async () => {
      left.add("made");
      return { id: "made", entryId: "support", runCount: 0 };
    }),
    getThread: vi.fn(async (id: string) => ({ id, runCount })),
    deleteThread: vi.fn(async (id: string) => {
      left.delete(id);
      return {};
    }),
    sendChatMessage: vi.fn(async () => {
      throw error;
    }),
    runOnThread: vi.fn(async () => {
      throw error;
    }),
  };
  return { client: calls as unknown as StudioClient, calls, left };
}
const fresh: RunTarget = { kind: "new-thread", name: "Where is my order?" };

it.each([
  ["a message", "Where is my order?", { chat: true }],
  ["fields", { order: "A-1" }, {}],
])("takes the conversation made for %s away again", async (_what, input, options) => {
  const server = api(refusal);
  await expect(startEntryRun(server.client, "support", input, fresh, options)).rejects.toBe(
    refusal,
  );
  expect(server.calls.createThread).toHaveBeenCalledTimes(1);
  expect([...server.left]).toEqual([]);
});

it("keeps it where the server may have started the run, and where it holds one", async () => {
  for (const [error, runs] of [
    [new StudioClientError(500, "internal", "no"), 0],
    [new TypeError("Failed to fetch"), 0],
    [refusal, 1],
  ] as const) {
    const server = api(error, runs);
    await expect(startEntryRun(server.client, "support", "Hi", fresh, { chat: true })).rejects.toBe(
      error,
    );
    expect([...server.left]).toEqual(["made"]);
  }
});

it("never deletes a conversation that was there before", async () => {
  const server = api(refusal);
  await expect(
    startEntryRun(
      server.client,
      "support",
      "Hi",
      { kind: "thread", threadId: "old" },
      { chat: true },
    ),
  ).rejects.toBe(refusal);
  expect(server.calls.deleteThread).not.toHaveBeenCalled();
});

it("sends the reasoning effort with a chat message too", async () => {
  const sendChatMessage = vi.fn(async () => ({ id: "run_1" }));
  await startEntryRun(
    { sendChatMessage } as unknown as StudioClient,
    "support",
    "Hi",
    { kind: "thread", threadId: "old" },
    { chat: true, reasoningEffort: "high" },
  );
  expect(sendChatMessage).toHaveBeenCalledWith(
    "old",
    { message: "Hi", reasoningEffort: "high" },
    { background: true },
  );
});
