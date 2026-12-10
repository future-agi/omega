export function statusNextActionsClaimBlocker(input: {
  readonly toolName: string;
  readonly claimScope: string;
  readonly examples: string;
}): string {
  return "`" + input.toolName + ".nextActions` are claim blockers for " + input.claimScope +
    ": follow them before finalizing, especially when they warn that " + input.examples + ".";
}
