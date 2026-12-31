/**
 * A hand-off to one helper starts nobody. The result used to say `ok: true`, so the step counted as passed, and the lead wrote
 * that part itself under the name of the helper.
 */
import { expect, it } from "vitest";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const judge = {
  id: "judge",
  goal: "Compare both drafts and name the better one",
  role: "review",
  independent: true,
  scope: ["drafts"],
  successCriterion: 'the answer has exactly the heading "Verdict"',
};

async function delegate(input: JsonObject, fanOutAdmission?: true) {
  let calls = 0;
  const tool = createDelegateSocietyTool({
    workerProvider: {
      id: "nobody",
      supports: ["text"],
      billing: "free",
      generate: async () => ((calls += 1), { content: "x" }),
    },
    workerExecutor: async () => ((calls += 1), "x"),
    ...(fanOutAdmission === undefined ? {} : { fanOutAdmission }),
  });
  const result = (await tool.execute(input, {} as ToolExecutionContext)) as JsonObject;
  return { result, calls };
}

it.each([undefined, true] as const)(
  "says that the one helper did not start (fanOutAdmission: %s)",
  async (admission) => {
    const { result, calls } = await delegate(
      { task: "judge the drafts", children: [judge] },
      admission,
    );
    expect(calls).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      executionSucceeded: false,
      control: "return_to_root",
    });
    expect(result["admission"]).toMatchObject({
      decision: "single",
      proposedChildCount: 1,
      admittedChildCount: 0,
    });
    expect(result["message"]).toContain("Helper judge was NOT started");
    expect(result["message"]).toContain("nothing may be credited to it");
  },
);

it("naming nobody stays the root's own choice, and no failure", async () => {
  for (const input of [{ task: "judge the drafts" }, { task: "judge the drafts", children: [] }]) {
    const { result, calls } = await delegate(input, true);
    expect(calls).toBe(0);
    expect(result).toMatchObject({
      ok: true,
      executionSucceeded: false,
      control: "return_to_root",
    });
  }
});
