/** Words the backend `/workflow` recipe command accepts (besides `--json`). */
export const WORKFLOW_GUIDE_ALIASES = {
  contextToDiff: ["context-diff", "context-to-diff", "coding", "m1.3"],
  firstTask: ["first-task"],
  m1Acceptance: ["m1", "m1-acceptance", "acceptance", "daily-driver", "readiness"],
} as const;

const WORKFLOW_GUIDE_LIST_WORDS = ["list", "ls"] as const;

/** True when `word` names a `/workflow` recipe or its list. */
export function isWorkflowGuideArgument(word: string): boolean {
  const lower = word.toLowerCase();
  return (
    [
      ...WORKFLOW_GUIDE_LIST_WORDS,
      ...WORKFLOW_GUIDE_ALIASES.contextToDiff,
      ...WORKFLOW_GUIDE_ALIASES.firstTask,
      ...WORKFLOW_GUIDE_ALIASES.m1Acceptance,
    ] as readonly string[]
  ).includes(lower);
}
