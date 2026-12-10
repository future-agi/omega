// delegation.maxResultChars: how much of a specialist's answer the parent gets back. Deterministic functionModel.
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { ModelRequest } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import type { OmegaAgentEvent } from "./types.js";
import { agentId, call, cleanup, toolText, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));

const worker = { name: "long-worker", description: "Writes a long answer", instructions: "Use only the supplied task." };
const isParent = (request: ModelRequest) => agentId(request) === "omega-agents-application";
const ANSWER = "y".repeat(10_000);

async function delegateOnce(maxResultChars: number | undefined, answer = ANSWER) {
  let parentResult = "";
  const provider = functionModel({ respond: (request) => {
    if (!isParent(request)) return answer;
    if (!request.messages.some((m) => m.role === "tool")) {
      return { toolCalls: [call("long-child", "omega_delegate", { agent: worker.name, task: "Write the long answer." })] };
    }
    parentResult = toolText(request, "long-child");
    return "Parent finished.";
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs),
    delegation: { subagents: [worker], ...(maxResultChars === undefined ? {} : { maxResultChars }) } });
  try {
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream("Delegate once.")) events.push(event);
    const finish = events.at(-1);
    if (finish?.type !== "finish") throw new Error("missing finish");
    return { record: finish.result.delegations?.[0], parent: JSON.parse(parentResult) as Record<string, unknown> };
  } finally { await handle.close(); }
}

describe("delegation.maxResultChars", () => {
  it("returns a 10,000-character answer whole when maxResultChars is 20,000", async () => {
    const { record, parent } = await delegateOnce(20_000);
    expect(record).toMatchObject({ outputChars: 10_000, truncatedForParent: false, output: ANSWER });
    expect(parent).toMatchObject({ truncatedForParent: false, output: ANSWER });
  });

  it("clips the same answer at the default 8,000 characters and says so", async () => {
    const { record, parent } = await delegateOnce(undefined);
    expect(record).toMatchObject({ outputChars: 10_000, truncatedForParent: true, output: "y".repeat(8_000) });
    expect(parent).toMatchObject({ truncatedForParent: true, output: "y".repeat(8_000) });
  });

  it("never splits a surrogate pair at the cut", async () => {
    // 2 UTF-16 units per emoji: a cut at 5 units would end on a lone high surrogate.
    const { record, parent } = await delegateOnce(5, "\u{1F600}".repeat(10));
    expect(record).toMatchObject({ outputChars: 20, truncatedForParent: true, output: "\u{1F600}".repeat(2) });
    expect(parent).toMatchObject({ truncatedForParent: true, output: "\u{1F600}".repeat(2) });
  });

  it.each([0, 200_001, 1.5])("refuses maxResultChars %s", async (maxResultChars) => {
    const provider = functionModel({ respond: () => "unused" });
    await expect(createOmegaAgent({ provider, workspaceRoot: await workspace(dirs),
      delegation: { subagents: [worker], maxResultChars } })).rejects.toThrow(/maxResultChars/);
  });
});
