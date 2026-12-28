// The models a run's agents run on, which decide whether an effort is offered: what the assistant sets comes before the
// model chosen on the page, and that one before the agent's own, in the order the server takes them.
import { describe, expect, it } from "vitest";
import { runningModels, sendsReasoningEffort } from "./run-options.js";

const OPUS = "anthropic:claude-opus-4-6";
const HAIKU = "anthropic:claude-haiku-4-5";
const LUNA = "openai:gpt-6-luna";
const agent = (nodeId: string, model: string, inline = false, agentId = nodeId) => ({
  nodeId,
  agentId,
  model,
  inline,
  instructions: "",
  tools: null,
});
const one = [agent("support", OPUS)];
const two = [agent("plan", OPUS), agent("write", LUNA)];

describe("the models of the next run", () => {
  it.each([
    ["the agent's own", one, undefined, undefined, [OPUS]],
    ["the chosen one", one, undefined, LUNA, [LUNA]],
    ["the assistant's, over the agent's", one, { model: HAIKU }, undefined, [HAIKU]],
    [
      "the assistant's, over the chosen one, which is not sent then",
      one,
      { model: HAIKU },
      LUNA,
      [HAIKU],
    ],
    [
      "the assistant's for the node, over its own for the entry",
      one,
      { model: LUNA, nodes: { support: { model: HAIKU } } },
      undefined,
      [HAIKU],
    ],
    [
      "the chosen one, over the assistant's for the node",
      one,
      { nodes: { support: { model: HAIKU } } },
      LUNA,
      [LUNA],
    ],
    ["one for each node", two, { nodes: { write: { model: HAIKU } } }, undefined, [OPUS, HAIKU]],
    [
      "one for an agent that two nodes run",
      [agent("a", OPUS, false, "x"), agent("b", OPUS, false, "x")],
      { nodes: { b: { model: HAIKU } } },
      undefined,
      [HAIKU, HAIKU],
    ],
    [
      "an inline agent's own, whatever is set",
      [...one, agent("check", HAIKU, true)],
      { model: LUNA },
      undefined,
      [LUNA, HAIKU],
    ],
    ["the chosen one before the page knows the agents", undefined, undefined, LUNA, [LUNA]],
    ["none before the page knows anything", undefined, undefined, undefined, []],
  ] as const)("are %s", (_name, agents, config, chosen, models) => {
    expect(runningModels(agents, config, chosen)).toEqual(models);
  });

  it("offer no effort as soon as one of them takes none", () => {
    const offered = (config: Parameters<typeof runningModels>[1], chosen?: string) =>
      sendsReasoningEffort(undefined, runningModels(two, config, chosen));
    expect(offered(undefined)).toBe(true);
    expect(offered({ nodes: { write: { model: HAIKU } } })).toBe(false);
    expect(sendsReasoningEffort(undefined, runningModels(one, { model: HAIKU }, LUNA))).toBe(false);
    expect(
      sendsReasoningEffort(
        undefined,
        runningModels([agent("support", HAIKU)], { model: OPUS }, undefined),
      ),
    ).toBe(true);
    expect(sendsReasoningEffort(undefined, [])).toBe(false);
  });
});
