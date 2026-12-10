/**
 * Append a reusable completion contract without changing a prompt that already carries it.
 * The exact block check makes repeated composition deterministic across runtime boundaries.
 */
export function appendCompletionInstructions(instructions: string, completionInstructions?: string): string {
  const completion = completionInstructions?.trim();
  if (completion === undefined || completion.length === 0 || instructions.includes(completion)) {
    return instructions;
  }
  return instructions.length === 0 ? completion : `${instructions}\n\n${completion}`;
}
