/** A declared control-transfer target. No provider, environment, sandbox or permission overrides. */
export interface OmegaAgentHandoffSpecialist {
  /** 1-48 lowercase letters, digits, '_' or '-', starting with a letter. */
  readonly name: string;
  /** Short description shown in the target's registered name. */
  readonly description: string;
  /** Added after the parent's instructions; never grants authority. */
  readonly instructions: string;
  /** Subset of the parent's tools. Default: file_list, file_read, workspace_search. */
  readonly tools?: readonly string[];
  /** Subset of the skills the main agent uses. Default: none. */
  readonly skills?: readonly string[];
}
/** Native, one-way transfers: the target finishes the conversation, not a subtask for the parent. */
export interface OmegaAgentHandoffOptions {
  /** The 1-16 registered targets available to the main agent and subsequent targets. */
  readonly specialists: readonly OmegaAgentHandoffSpecialist[];
  /** Total transfers per invocation, 1-8. Default 2. No automatic return to the main agent. */
  readonly maxDepth?: number;
}
/** One accepted transfer; order and depth are per invocation, not across session continuations. */
export interface OmegaAgentHandoffRecord {
  readonly from: string;
  readonly to: string;
  readonly depth: number;
  readonly reason: string;
}
