// The tool journal omega dev keeps by itself: one concern. A run cut off in the middle of a call (a crash, Ctrl+C, a reload)
// then finds that call when it is continued, and stops there instead of sending it a second time. It is core's own file
// journal, in a private folder beside the project's default store, and it is only the last resort: a journal the project gives
// its app or runner, one it sets for the process, and an OMEGA_TOOL_JOURNAL_DIR of the shell or of the project's env all
// come first (an empty one means no journal). store/dev-tool-journal-sweep.ts removes its old files.
import { accessSync, chmodSync, constants, mkdirSync } from "node:fs";
import path from "node:path";

const DIR_ENV = "OMEGA_TOOL_JOURNAL_DIR";

/** The folder of a project's own journal. */
export function studioDevToolJournalDir(root: string): string {
  return path.join(root, ".omega", "studio", "tool-journal");
}

/**
 * Names `dir` as this process's journal folder unless `env` names one, once the project's env is in place and before any of its
 * code loads. A folder that cannot be written is left out, since core refuses to build a runtime with one: the project runs as it
 * did without a journal.
 */
export function useStudioDevToolJournal(dir: string, env: NodeJS.ProcessEnv = process.env): void {
  if (Object.hasOwn(env, DIR_ENV) && env[DIR_ENV] !== undefined) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    accessSync(dir, constants.W_OK);
  } catch {
    return;
  }
  env[DIR_ENV] = dir;
}
