import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  builtInToolIdentity,
  type JsonObject,
  type RuntimeMiddleware,
  type ToolDefinition,
} from "@omega/core";
import { ownField } from "../own-fields.js";

/** The arguments of Omega's own tools that name a file or folder. */
const PLACES = ["path", "from", "to"] as const;

/**
 * `~/notes.txt` in a call of the model is the person's home folder, as in a shell and as the chat shows it. Without this the
 * file tools made a folder named `~` in the project, and the card asked about `~/notes.txt`, which reads like the home folder.
 *
 * Done once and before everything else that reads the call: the question, the tool, its checkpoint and the hooks then all see
 * the same path. Only for Omega's own tools; a tool from elsewhere gets what the model wrote.
 */
export function homePathMiddleware(
  tools: readonly ToolDefinition[],
  workspaceRoot: string,
): RuntimeMiddleware {
  const own = new Set(
    tools
      .filter((tool) => builtInToolIdentity(ownField(tool, "annotations")) === tool.name)
      .map((tool) => tool.name),
  );
  const changed = (name: string, args: unknown): JsonObject | undefined =>
    own.has(name) ? withHomePaths(args, workspaceRoot) : undefined;
  return {
    name: "chat-home-path",
    editsArguments: (call) => changed(call.name, ownField(call, "arguments")) !== undefined,
    beforeTool(call) {
      const args = changed(call.name, ownField(call, "arguments"));
      return args === undefined ? undefined : { arguments: args };
    },
  };
}

/** The arguments with the home folder in place of a leading `~`; undefined when there is none. */
function withHomePaths(args: unknown, workspaceRoot: string): JsonObject | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const places = PLACES.flatMap((name) => {
    const written = ownField(args as JsonObject, name);
    if (typeof written !== "string" || !/^~(?=$|[\\/])/u.test(written)) return [];
    return [[name, path.join(homedir(), written.slice(1))] as const];
  });
  // A project can really have a folder of that name; then it is meant, as in every version before.
  if (places.length === 0 || homedir() === "" || exists(path.resolve(workspaceRoot, "~")))
    return undefined;
  return { ...(args as JsonObject), ...Object.fromEntries(places) };
}

function exists(place: string): boolean {
  return lstatSync(place, { throwIfNoEntry: false }) !== undefined;
}
