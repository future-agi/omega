/**
 * @module highlight/shell
 *
 * Shell script fences (`bash`, `sh`, `shell`, `zsh`): every line is shell. The lexer is
 * highlight/_shell.mjs, shared with highlight/console.mjs.
 */

import { languageFrom } from "./_scan.mjs";
import { lexShell } from "./_shell.mjs";

export const language = languageFrom(["bash", "sh", "shell", "zsh"], (code, tokens) => lexShell(code, tokens));
