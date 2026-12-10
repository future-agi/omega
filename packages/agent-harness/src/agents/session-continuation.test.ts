import { afterEach, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { cleanup, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));

it("restores the follow-through marker on the saved note, not on human replies", async () => {
  const workspaceRoot = await workspace(dirs);
  const sessionId = "follow-through";
  const provider = scriptedModel({ turns: ["Shall I run workspace_edit on data/east.csv?", "Acknowledged.", "Recorded."] });
  const first = await createOmegaAgent({ workspaceRoot, provider, memory: false });
  let note;
  try {
    await first.run({ sessionId, task: "Check the typo." });
    expect((await first.run({ sessionId, task: "Yes, go ahead." })).status).toBe("completed");
    note = provider.requests[2]?.messages.at(-1);
    expect(note).toMatchObject({ role: "user", metadata: { runtimeContinuation: "action_follow_through" } });
  } finally { await first.close(); }

  const resumedProvider = scriptedModel({ turns: ["Hello."] });
  const resumed = await createOmegaAgent({ workspaceRoot, provider: resumedProvider, memory: false });
  try {
    expect((await resumed.run({ sessionId, task: "Hello." })).status).toBe("completed");
    const userHistory = resumedProvider.requests[0]!.messages.filter(m => m.role === "user");
    expect(userHistory.map(m => [m.content, m.metadata?.runtimeContinuation])).toEqual([
      ["Check the typo.", undefined], ["Yes, go ahead.", undefined], [note!.content, "action_follow_through"], ["Hello.", undefined]
    ]);
  } finally { await resumed.close(); }
});
