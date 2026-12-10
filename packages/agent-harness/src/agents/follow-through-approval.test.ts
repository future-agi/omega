import { readFile } from "node:fs/promises";
import path from "node:path";
import { scriptedModel } from "@omega/core/testing";
import { expect, it } from "vitest";
import { createOmegaAgent } from "./create.js";
import { cleanup, workspace } from "./phase3.fixture.js";
import { readOmegaAgentSession } from "./session-read.js";

it("shows the post-note write as a pending approval before any file is written", async () => {
  const dirs: string[] = [];
  const workspaceRoot = await workspace(dirs);
  const sessionId = "proposal";
  const args = { path: "proposed.txt", content: "proposed change" };
  const provider = scriptedModel({ turns: ["Shall I run file_write?", "Acknowledged.", {
    content: "", toolCalls: [{ id: "proposed-write", name: "file_write", arguments: args }]
  }] });
  const agent = await createOmegaAgent({ workspaceRoot, provider, memory: false, durableApprovals: true });
  try {
    await agent.run({ sessionId, task: "Suggest a change." });
    const result = await agent.run({ sessionId, task: "Yes, go ahead." });
    expect(provider.requests.at(-1)?.messages.at(-1)?.metadata?.runtimeContinuation).toBe("action_follow_through");
    expect(result.status).toBe("suspended");
    expect(result.pendingApproval?.requests).toEqual([
      expect.objectContaining({ callId: "proposed-write", toolName: "file_write", arguments: args })
    ]);
    expect((await readOmegaAgentSession(workspaceRoot, sessionId))?.pendingApproval).toEqual(result.pendingApproval);
    await expect(readFile(path.join(workspaceRoot, args.path))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await agent.close();
    await cleanup(dirs);
  }
});
