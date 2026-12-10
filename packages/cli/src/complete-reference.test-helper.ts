import { fullHelpText } from "./cli-main.js";

/** The complete every-flag reference the help pages are sliced from (`omega help --all` prints its synopsis). */
export function completeReference(): string {
  return fullHelpText();
}
