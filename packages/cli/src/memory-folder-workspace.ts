import path from "node:path";

/**
 * The workspace a memory command uses when none is named: the folder's name. In the chat's own memory file it is the project
 * id of the chat, which a renamed folder keeps, so that the command and the chat see the same records.
 */
export async function folderWorkspaceId(storePath: string, unnamed = "workspace"): Promise<string> {
  const folder = process.cwd();
  const store = path.resolve(storePath);
  const { resolveMemoryStorePath } = await import("./chat/memory-store-path.js");
  if (
    store === path.join(folder, ".omega", "chat-memory.json") ||
    store === resolveMemoryStorePath([], folder)
  ) {
    return (await import("./chat/agent-runtime.js")).readProjectId([], folder);
  }
  return path.basename(folder) || unnamed;
}
