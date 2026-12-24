/** The member rows of `omega society run`: every end that is not a success is a failure, whatever its name. */
import { describe, expect, it } from "vitest";
import { membersOf, societyMemberFailed } from "./society-run-command.js";
import { foldSocietyTree } from "./society/fold-tree.js";
import type { SocietyEvent, SocietyStatus, SocietyTree } from "./society/contract.js";

/** One member "a" that ends without success in team t1 and is run again in t2; its first end has the state `status`. */
function treeWith(status: string): SocietyTree {
  const events: SocietyEvent[] = ["t1", "t2"].flatMap((nodeId): SocietyEvent[] => [
    { kind: "plan", nodeId, title: nodeId },
    { kind: "agent.start", nodeId, agentId: "a", label: "researcher" },
    { kind: "agent.end", nodeId, agentId: "a", ok: nodeId === "t2", summary: "it took too long" },
  ]);
  const tree = foldSocietyTree(events);
  const nodes = [...tree.nodes].map(([id, node]) => {
    const agents = node.agents.map((agent) =>
      agent.status === "failed" ? { ...agent, status: status as SocietyStatus } : agent,
    );
    return [id, { ...node, agents }] as const;
  });
  return { ...tree, nodes: new Map(nodes) };
}

describe("a member that did not succeed", () => {
  it.each(["failed", "timed_out", "failed_early"])("%s: its row has the reason", (status) => {
    const tree = treeWith(status);
    const first = { ...tree, nodes: new Map([...tree.nodes].slice(0, 1)) };
    expect(membersOf(first)).toEqual([
      { id: "a", role: "researcher", nodeId: "t1", status, reason: "it took too long" },
    ]);
  });

  it.each(["failed", "timed_out", "failed_early"])(
    "%s: its part done again is a second attempt",
    (status) => {
      expect(membersOf(treeWith(status))).toEqual([
        { id: "a", role: "researcher", nodeId: "t2", status: "ok", attempts: 2 },
      ]);
    },
  );

  it("a member that succeeded or still works is none", () => {
    expect(["ok", "running", "timed_out"].map(societyMemberFailed)).toEqual([false, false, true]);
  });
});
