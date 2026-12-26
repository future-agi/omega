/**
 * The chat's opt-in `memberCopies` society setting (launch flag `--society-member-copies`, `/society-config member-copies
 * on|off` in the terminal UI). OFF by default. With it on, a society turn's members work in their own copies of the
 * workspace (`society/member-copies.ts`), each copy member's file and shell tools are the session's own, rooted in its
 * copy through the same read-root sandbox the session builds (`createReadRootSandbox`, the chat's sandbox policy) with
 * no extra read directories, and one approval card guards the user's tree at the end.
 */
import type { Sandbox, ToolDefinition } from "@omega/core";
import type { SocietyMemberCopyTools } from "../society/tool-member-runner.js";
import { guardCompileCacheFrom } from "./compile-cache-guard.js"; import { createReadRootSandbox } from "./read-root-sandbox.js";

/** The launch flag that turns the setting on for the session. */
export const SOCIETY_MEMBER_COPIES_FLAG = "--society-member-copies";

/** Whether the launch arguments turn the chat's `memberCopies` society setting on. */
export function resolveSocietyMemberCopiesFromArgs(args: readonly string[]): boolean {
  return args.includes(SOCIETY_MEMBER_COPIES_FLAG);
}

/**
 * A copy member's tools for the chat: the session's own tool definitions, each run in a sandbox rooted at the member's
 * copy, made as the session's own sandbox is made (and, in the terminal UI, governed as the session's agent-terminal
 * sandbox is, through `wrap`).
 */
export function chatSocietyMemberCopyTools(input: {
  readonly workspaceRoot: string;
  readonly tools: readonly ToolDefinition[];
  readonly wrap?: (sandbox: Sandbox) => Sandbox;
}): SocietyMemberCopyTools {
  return {
    workspaceRoot: input.workspaceRoot,
    tools: input.tools,
    sandboxFor: (root) => {
      const sandbox = guardCompileCacheFrom(createReadRootSandbox({ primaryRoot: root, getExtraReadDirs: () => [] }));
      return input.wrap !== undefined ? input.wrap(sandbox) : sandbox;
    },
  };
}
