import { loopTurn } from "../../loop-turn.js";
import { safeTuiText } from "./error-safety.js";

/**
 * V8 makes the code of a regular expression when it is first used, and better code at the second use. A text that is shown goes through
 * dozens of them, which look for secrets: the first one takes 20 ms, the next ones a fraction of one. The first texts of a chat come
 * when its session begins, together with much else. So they are used here before that, in turns of their own. What a message uses is in
 * first-message-ready.ts.
 */
const FIRST_USES: readonly (() => unknown)[] = [
  () => safeTuiText("Omega is ready when you are"),
  () => safeTuiText("What should Omega do next?"),
];

/** `uses` one after another, each in a turn of its own. What fails here fails where it is needed. */
export async function patternsAhead(uses: readonly (() => unknown)[] = FIRST_USES): Promise<void> {
  for (const use of uses) {
    await loopTurn();
    try {
      use();
    } catch {
      // told there
    }
  }
  await loopTurn();
}
