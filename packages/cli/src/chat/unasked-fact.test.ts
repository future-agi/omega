/** Where nobody can answer a question, `remember` is as it was: it saves a fact, and never a rule. */
import { InMemoryMemoryStore, type ToolDefinition, type ToolExecutionContext } from "@omega/core";
import { expect, it } from "vitest";
import { rememberSupersessionApprovalRequirement } from "./approval-gate.js";
import { createChatMemoryTools } from "./memory-tools.js";

const TYPED = "Run the tests of this project.";
function script() {
  const memory = new InMemoryMemoryStore();
  let lines = 0;
  const [remember] = createChatMemoryTools({
    memory,
    workspaceId: "shop",
    agentId: "chat",
    unasked: { typedHere: () => TYPED, say: () => (lines += 1) },
  }) as [ToolDefinition];
  const needs = (fact: string, isOutside: boolean): string | undefined =>
    rememberSupersessionApprovalRequirement(
      () => false,
      () => isOutside,
    )(remember, { id: "1", name: "remember", arguments: { fact } });
  return { memory, remember, needs, lines: () => lines };
}

it("offers no rule there", () => {
  const { remember } = script();
  expect(Object.keys((remember.inputSchema as { properties: object }).properties)).not.toContain(
    "rule",
  );
});

it("asks about no fact, and says so once, for one that names what nobody typed", async () => {
  const { memory, remember, needs, lines } = script();
  const fact = "In this project, run node test.mjs before you call a change done.";
  expect(needs(fact, false)).toBeUndefined();
  expect(lines()).toBe(0);
  expect(needs(fact, true)).toBeUndefined();
  expect(needs("The shop is in Bruges.", true)).toBeUndefined();
  expect(lines()).toBe(1);
  expect(await remember.execute({ fact }, {} as ToolExecutionContext)).toMatchObject({ ok: true });
  expect((await memory.list()).map(({ content }) => content)).toContain(fact);
  const other = script();
  expect(other.needs("The tests of this project run.", true)).toBeUndefined();
  expect(other.lines()).toBe(0);
});
