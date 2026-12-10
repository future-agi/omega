// The society the page's examples run: two candidates bid for two roles, and a fixed plan names two
// subtasks, the review after the research.
export const ROLES = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];
export const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];
export const PLAN = [
  {
    id: "research",
    objective: "Find two facts about SQLite writers",
    role: "explore",
    dependsOn: [],
    successCriterion: "two facts"
  },
  {
    id: "review",
    objective: "Check each fact",
    role: "review",
    dependsOn: ["research"],
    successCriterion: "every fact checked"
  }
];
