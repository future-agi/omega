/**
 * @module highlight/console
 *
 * `console` fences: a terminal session. A line that starts with a `$ ` prompt is a
 * command (the prompt is `t-p`, the rest is shell, highlight/_shell.mjs), and so is each
 * line that continues it after a trailing `\`. Every other line is output, left plain.
 *
 *   $ OMEGA_OFFLINE=1 omega run agent.json --trace-out run.jsonl
 *   run finished: 3 turns
 */

import { languageFrom } from "./_scan.mjs";
import { lexShell } from "./_shell.mjs";

const PROMPT = /^([ \t]*)(\$)( |$)/;

function lexConsole(code, tokens) {
  let continues = false; // the previous command line ended with a backslash
  code.split("\n").forEach((line, index) => {
    if (index > 0) tokens.push(null, "\n");
    const prompt = PROMPT.exec(line);
    if (prompt) {
      tokens.push(null, prompt[1]);
      tokens.push("t-p", prompt[2]);
      tokens.push(null, prompt[3]);
      lexShell(line.slice(prompt[0].length), tokens);
    } else if (continues) {
      lexShell(line, tokens, { command: false });
    } else {
      tokens.push(null, line);
      return;
    }
    continues = /\\$/.test(line);
  });
}

export const language = languageFrom(["console"], lexConsole);
