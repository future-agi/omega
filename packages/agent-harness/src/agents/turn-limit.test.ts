import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";

it("exposes turn_limit on a completed harness result after numeric finalization", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-turn-limit-"));
  const provider = functionModel({ respond: (request, { call }) => request.toolChoice === "none"
    ? { content: "Final answer." }
    : { toolCalls: [{ id: `read-${call}`, name: "file_read", arguments: { path: `step-${call}.txt` } }] } });
  try {
    await writeFile(path.join(root, "step-1.txt"), "one");
    await writeFile(path.join(root, "step-2.txt"), "two");
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", maxTurns: 2 });
    try {
      const result = await handle.run("Read the steps indefinitely.");
      expect(result).toHaveProperty("stopReason", "turn_limit");
      expect(result.status).toBe("completed");
      expect(result.output).toBe("Final answer.");
      expect(provider.calls).toBe(3);
      expect(provider.requests[2]?.toolChoice).toBe("none");
      expect(result.toolCalls).toBe(2);
    } finally { await handle.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("omits stopReason on an uncapped harness answer", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-turn-limit-early-"));
  try {
    const handle = await createOmegaAgent({ provider: scriptedModel({ turns: ["Done early."] }), workspaceRoot: root, persistence: "ephemeral", maxTurns: 2 });
    try {
      const result = await handle.run("Answer now.");
      expect(result.status).toBe("completed");
      expect(result.output).toBe("Done early.");
      expect(result).not.toHaveProperty("stopReason");
    } finally { await handle.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
