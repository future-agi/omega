// defineTeam builds input -> agents in order -> final, feeds each agent the previous agent's content,
// slugs the name into the id unless id is set, copies the labels, and refuses an empty team.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./graph.ts";

test("the team graph", async () => {
  assert.deepEqual(await main(), {
    id: "changelog-team",
    namedId: "changelog-v2",
    nodes: ["input", "agent_1_planner", "agent_2_writer <- nodes.agent_1_planner.content", "final <- nodes.agent_2_writer.content"],
    edges: ["input -> agent_1_planner", "agent_1_planner -> agent_2_writer", "agent_2_writer -> final"],
    labels: { description: "Plans and writes a changelog entry.", version: "2", owner: "docs" },
    empty: "defineTeam requires at least one agent."
  });
});
