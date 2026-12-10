export interface ChatM1AcceptancePlaceholder {
  readonly token: string;
  readonly description: string;
  readonly sourceCommands: readonly string[];
  readonly example: string;
}

export const M1_ACCEPTANCE_PLACEHOLDERS: readonly ChatM1AcceptancePlaceholder[] = [
  {
    token: "<answers.json>",
    description: "Path to a no-secret setup answer file for `/setup plan --answers` and `/setup apply --answers`.",
    sourceCommands: ["/setup bootstrap --write --yes --json", "/setup bootstrap --json", "/setup questions --json", "/setup plan --json"],
    example: ".omega/setup.answers.json"
  },
  {
    token: "<file>",
    description: "Workspace file to pin as editable task context.",
    sourceCommands: ["/map --json", "/ls <dir>", "/context --json"],
    example: "packages/cli/src/chat/readiness-surface.ts"
  },
  {
    token: "<dir>",
    description: "Workspace directory to pin as read-only context.",
    sourceCommands: ["/map --json", "/ls .", "/context --json"],
    example: "packages/cli/src/chat"
  },
  {
    token: "[command]",
    description: "Optional governed local test/lint command; omit it to use configured defaults.",
    sourceCommands: ["/commands /test --json", "/commands /lint --json", "/setup verify --json"],
    example: "pnpm --filter @omega/cli test"
  },
  {
    token: "<task>",
    description: "Bounded natural-language work item for a model turn or background lane.",
    sourceCommands: ["/workflow context-diff --json", "/acceptance --json"],
    example: "verify the chat readiness receipt includes model-provider discovery"
  },
  {
    token: "<id>",
    description: "Background task id emitted by the team-lane receipts.",
    sourceCommands: ["/tasks --json", "/task <id> --json"],
    example: "task_<id>"
  }
];
