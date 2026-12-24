import path from "node:path";
import { resolveChatStateDirectory } from "./state-directory.js";
import { valueAfter } from "./utils.js";

/** Resolve an explicit store, otherwise the chat state directory (the workspace `.omega` unless one is configured). */
export function resolveMemoryStorePath(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = valueAfter(args, "--memory-store");
  if (override !== undefined) {
    return path.resolve(workspaceRoot, override);
  }
  return path.join(resolveChatStateDirectory(workspaceRoot, env), "chat-memory.json");
}
