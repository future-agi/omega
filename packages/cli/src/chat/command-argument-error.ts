/** The refusal a builtin command gives for arguments it does not take (same shape as `/ps`, `/status`). */
export interface UnexpectedArgumentsSpec {
  readonly line: string;
  readonly token: string;
  readonly args: string;
  readonly json: boolean;
  /** The accepted grammar in words, e.g. "--json" or "diagnostics on|off and --json". */
  readonly accepts: string;
  readonly valid: readonly string[];
  readonly examples: readonly string[];
}

export function formatUnexpectedArgumentsError(spec: UnexpectedArgumentsSpec): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: spec.line.trim(),
    token: spec.token,
    reason: "unexpected-arguments",
    args: spec.args,
    valid: [...spec.valid],
    examples: [...spec.examples],
  };
  if (spec.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${spec.token} only accepts ${spec.accepts}.`,
    `  Extra arguments: ${spec.args}`,
    `  Try: ${spec.examples[0] ?? spec.token}`,
    "",
  ].join("\n");
}
