/** The small, honest checklist shown when first-run setup reaches its final step. */
export interface GettingStartedChecklistItem {
  readonly label: string;
  readonly command: string;
  readonly complete: boolean;
}

/** The steps this chat and its project memory show as done. */
export interface GettingStartedProgress {
  readonly team?: boolean;
  readonly review?: boolean;
  readonly lessons?: boolean;
}

/** `command` names only commands that tick their row. */
export function gettingStartedChecklist(
  providerConfigured: boolean,
  progress: GettingStartedProgress = {},
): readonly GettingStartedChecklistItem[] {
  return [
    { label: "Connect a model", command: "/login", complete: providerConfigured },
    {
      label: "Run work with a team",
      command: "/delegate · /background",
      complete: progress.team === true,
    },
    { label: "Finish and review the unit", command: "/review", complete: progress.review === true },
    {
      label: "Keep lessons for the next project",
      command: "/remember",
      complete: progress.lessons === true,
    },
  ];
}
