/**
 * Omega's own folders (`.omega` in a project, `~/.omega`, `OMEGA_HOME`) are protected: no tool of a chat reads them, and a
 * command that names one is refused. A listing for a person leaves them out, so the model does not name them in its next
 * command. A refusal says it in plain words (own-folder-refusal.ts).
 */
import path from "node:path";
import type { JsonObject, JsonValue } from "@omega/core";
import { chatOmegaVaultPaths } from "./sandbox-policy.js";

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The result of `file_list` without Omega's own folders. `directory` is the folder the call named, relative to the workspace. */
export function withoutOwnFolders(
  result: JsonValue,
  directory: unknown,
  workspaceRoot: string,
  env?: NodeJS.ProcessEnv,
): JsonValue {
  if (!isJsonObject(result) || !Array.isArray(result.entries)) return result;
  const root = path.resolve(workspaceRoot);
  const listed = path.resolve(root, typeof directory === "string" ? directory : ".");
  const own = new Set([path.join(root, ".omega"), ...chatOmegaVaultPaths(root, env)]);
  const kept = (name: JsonValue): boolean =>
    typeof name !== "string" || !own.has(path.resolve(listed, name));
  if (result.entries.every(kept)) return result;
  return {
    ...result,
    entries: result.entries.filter(kept),
    ...(Array.isArray(result.details)
      ? {
          details: result.details.filter(
            (entry) => !isJsonObject(entry) || kept(entry.name ?? null),
          ),
        }
      : {}),
  };
}
