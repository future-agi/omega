/**
 * A question beside the chat on a running session (`/btw` in the full-screen chat): one model call without tools, made as the typed command makes
 * its own. It runs in a command scope of its own, so nothing that it prints lands in the chat. Loaded by the first question.
 */
import type { ChatSlashCompositionRuntime } from "../slash-command-composition.js";
import { type CommandScopes, newCommandScope } from "./command-scope.js";

type Ask = ChatSlashCompositionRuntime["askBeside"];

export interface SideQuestionSession {
  /** The runner of the session; undefined until that is ready, and once it has ended. */
  readonly run: Ask | undefined;
  readonly scopes: Pick<CommandScopes, "run" | "settle">;
  /** What a command that reads the conversation waits for before it runs. */
  readonly prepare: () => Promise<void>;
  /** The call did not go through. */
  readonly failed: (error: unknown) => void;
  /** The call is over, and what it cost is counted. */
  readonly ended: () => void;
}

export async function askOnSession(
  { run, scopes, prepare, failed, ended }: SideQuestionSession,
  question: string,
  { thread, signal = new AbortController().signal }: Parameters<Ask>[1],
): Promise<string> {
  if (run === undefined) throw new Error("Omega is still starting. Ask again in a moment.");
  const scope = newCommandScope(signal);
  try {
    return await scopes.run(scope, async () => {
      await prepare();
      return run(question, { thread, signal });
    });
  } catch (error) {
    failed(error);
    throw error;
  } finally {
    scopes.settle(scope);
    ended();
  }
}
