// Stub handlers for step 3's own requests (see stub-model.ts). Not a model; never a fixture.
//
// The proposer of `omega optimize --generate` (packages/core/src/optimization-generate.ts): its request's system
// prompt starts with PROPOSER_PREFIX and its user message carries the current instructions between """ lines, the
// failing fit cases ("Input: ...") with their judge feedback ("- output.regex: Output did not match /<fact>/.") and
// "(proposal <i> of <n>, round <r>)". The stub answers deterministically from that text alone: proposal i keeps the
// current instructions and appends one rule line for each of the first i shown failures whose fact the
// instructions do not hold yet, inside <improved_instructions>. The seeded order of the shown failures is the
// product's; the stub reads it as given.
//
// The agent's own requests need no handler here: the generic supportAgent answers a policy case from a
// policy sentence or a learned rule line in its system prompt, and, in `omega optimize` (no lookup tools), any
// case from a learned rule line; otherwise a knowledge-base or payment case answers "could not find that" and a
// deadline case says it cannot check the date. The in-process held-out run uses the lookup tools.
import type { StubHandler } from "../stub-model.ts";

/** The start of the generate proposer's system prompt (optimization-generate.ts PROPOSER_SYSTEM_PROMPT). */
export const PROPOSER_PREFIX = "You improve the instructions (system prompt) of an AI agent";

/** One failing fit case as the proposer prompt shows it: its input and the fact its regex judge did not find. */
export interface ShownFailure { readonly input: string; readonly fact: string }

/** The current instructions, the shown failures and the proposal number, read from a proposer prompt. */
export function readProposerPrompt(prompt: string): { instructions: string; failures: ShownFailure[]; proposal: number } {
  const instructions = /^Current instructions:\n"""\n([\s\S]*?)\n"""/m.exec(prompt)?.[1] ?? "";
  const failures: ShownFailure[] = [];
  for (const block of prompt.split(/\n\n(?=Failure \d+: )/)) {
    const input = /^Input: (.*)$/m.exec(block)?.[1];
    const pattern = /did not match \/(.*)\/\.$/m.exec(block)?.[1];
    if (input !== undefined && pattern !== undefined) failures.push({ input, fact: pattern.replace(/\\(.)/g, "$1") });
  }
  const proposal = Number(/\(proposal (\d+) of \d+, round \d+\)/.exec(prompt)?.[1] ?? "1");
  return { instructions, failures, proposal };
}

/** The rule line the stub proposer writes for one failure. */
export const ruleLine = (failure: ShownFailure) => `Rule from review: an answer to "${failure.input}" must include "${failure.fact}".`;

/** The improved instructions the stub proposer writes for a prompt. */
export function proposeInstructions(prompt: string): string {
  const { instructions, failures, proposal } = readProposerPrompt(prompt);
  const fresh = failures.filter((f) => !instructions.includes(f.fact)).slice(0, proposal);
  return [instructions, ...fresh.map(ruleLine)].join("\n");
}

const proposer: StubHandler = (_request, v) =>
  v.system.startsWith(PROPOSER_PREFIX) ? { content: `<improved_instructions>\n${proposeInstructions(v.question)}\n</improved_instructions>` } : undefined;

export const handlers: readonly StubHandler[] = [proposer];
