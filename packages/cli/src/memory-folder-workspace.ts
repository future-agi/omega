import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * The workspace a memory command uses when none is named: the folder's name. In the chat's own memory file it is the project
 * id of the chat, which a renamed folder keeps, so that the command and the chat see the same records.
 */
export async function folderWorkspaceId(storePath: string, unnamed = "workspace"): Promise<string> {
  const folder = process.cwd();
  const store = realFile(storePath);
  const { resolveMemoryStorePath } = await import("./chat/memory-store-path.js");
  if (
    store === realFile(path.join(folder, ".omega", "chat-memory.json")) ||
    store === realFile(resolveMemoryStorePath([], folder))
  ) {
    return (await import("./chat/agent-runtime.js")).readProjectId([], folder);
  }
  return path.basename(folder) || unnamed;
}

/** The file under the real name of its folder: Windows and macOS open it in any case, and a link leads to it too. */
function realFile(file: string): string {
  const named = path.resolve(file);
  try {
    return path.join(realpathSync.native(path.dirname(named)), path.basename(named));
  } catch {
    return named; // no such folder yet
  }
}
