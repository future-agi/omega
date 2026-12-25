import {
  classifyAncestor,
  omegaToolCallContext,
  type ProcessEntry,
  processAncestry,
} from "../chat/tool-call-ancestry.js";

/** Where a command comes from: its environment, and the processes above it when they are not to be read. */
export interface CommandOrigin {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly ancestry?: (() => readonly ProcessEntry[] | undefined) | undefined;
}

/** Whether a model may have written this command: the marker of a tool call, or an Omega above this process. */
export function insideOmega(by: CommandOrigin): boolean {
  const env = by.env ?? process.env;
  // A hook is the person's own command: Omega starts it, without the marker of a tool call.
  const above = env.OMEGA_HOOK_EVENT ? [] : ((by.ancestry ?? processAncestry)() ?? []);
  return (
    omegaToolCallContext(
      env,
      above.filter(({ command }) => classifyAncestor(command) === "omega"),
    ) !== undefined
  );
}
