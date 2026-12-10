// A charter for the tree examples: a goal, its success criteria, a step budget and the depth a node
// may still grow below itself.
import type { Charter } from "@omega/core";

export function charter(goal: string, depthRemaining: number): Charter {
  return {
    goal,
    successCriteria: [goal],
    budget: { steps: 4, depthRemaining },
    authorityScope: ["execute", "decompose", "delegate"]
  };
}
