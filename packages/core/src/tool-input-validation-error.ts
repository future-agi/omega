/** A schema refusal is model-repairable input feedback, not a tool execution exception. */
export class ToolInputValidationError extends Error {
  constructor(toolName: string, details: string) {
    super(`Invalid input for ${toolName}: ${details}. Fix the arguments and call the tool again.`);
    this.name = "ToolInputValidationError";
  }
}
