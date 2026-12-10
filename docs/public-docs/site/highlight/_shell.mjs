/**
 * @module highlight/_shell
 *
 * The POSIX shell lexer, shared by highlight/shell.mjs (a script: every line is shell)
 * and highlight/console.mjs (a session: only lines after a `$ ` prompt are shell).
 *
 * What it tells apart:
 *   - the command word of each command (`t-f`), after a line start, `;`, `|`, `&&`,
 *     `||`, `(`, `$(`, `then`, `do`, … and after `VAR=value ` prefixes and `sudo`/`env`;
 *   - shell keywords in command position (`if`, `then`, `fi`, `for`, `do`, …) (`t-k`);
 *   - `--flags` and `-x` (`t-fl`), `$VAR`, `${VAR}`, `$1` and bare `OMEGA_*` names (`t-v`);
 *   - quoted strings (`t-s`), with `$VAR` inside double quotes still a variable;
 *   - `# comments` that start a word (`t-c`); a `#` inside a word is text;
 *   - pipes, `&&`, `;` and redirections (`t-o`), and heredocs: the `<<EOF` operator and
 *     its terminator line are `t-o`, the body between them `t-s`.
 *
 * Anything else is plain text, so the output text always equals the input.
 */

import { Cursor, SPACE } from "./_scan.mjs";

const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "in", "!", "{", "}"]);
/** After these the next word is still a command (`then ls`, `sudo rm`, `env X=1 node`). */
const COMMAND_NEXT = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "sudo", "env", "exec", "nohup", "time", "command", "xargs", "npx"]);

const ASSIGNMENT = /[A-Za-z_][A-Za-z0-9_]*(?==)/y;
const FLAG = /--?[A-Za-z0-9][\w.-]*|--?(?=[\s=]|$)/y;
const OMEGA_NAME = /OMEGA_[A-Z0-9_]*(?![\w-])/y;
const WORD = /(?:[^\s|&;()<>'"`$\\#]|#(?<=\S#))+/y;
const ESCAPE = /\\[\s\S]?/y;
const VARIABLE = /\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@#?$!*-]|\{[^}\n]*\}?)/y;
const SINGLE_QUOTED = /\$?'[^']*'?/y;
const DOUBLE_TEXT = /(?:[^"\\$`]|\\[\s\S])+/y;
const BACKTICK = /`(?:[^`\\]|\\[\s\S])*`?/y;
const HEREDOC = /<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/y;
const OPERATOR = /&&|\|\||;;|\|&|[|;&]|[0-9]*(?:>>|>&|&>|<<<|>|<)[0-9-]?/y;
const COMMENT = /#[^\n]*/y;

/**
 * Lex shell source into `tokens`.
 *
 * @param {string} code
 * @param {import("./_scan.mjs").Tokens} tokens
 * @param {{ command?: boolean }} [options]  `command`: the first word is a command (default true)
 */
export function lexShell(code, tokens, { command = true } = {}) {
  const cursor = new Cursor(code);
  const heredocs = []; // { tag, strip } waiting for the next newline
  const substitutions = []; // depth of open "$(" (their ")" is an operator)
  let commandNext = command; // the next word is a command
  let wordStart = true; // the cursor is at the start of a word
  let lastCommand = ""; // the command word of the current command

  while (!cursor.done()) {
    const ch = code[cursor.pos];
    let match;
    if (ch === "\n") {
      tokens.push(null, cursor.char());
      if (heredocs.length > 0) readHeredocBodies(cursor, tokens, heredocs.splice(0));
      commandNext = true;
      wordStart = true;
      continue;
    }
    if ((match = cursor.eat(SPACE))) {
      tokens.push(null, match[0]);
      wordStart = true;
      continue;
    }
    if (wordStart && ch === "#") {
      tokens.push("t-c", cursor.eat(COMMENT)[0]);
      continue;
    }
    if ((match = cursor.eat(HEREDOC))) {
      tokens.push("t-o", match[0]);
      heredocs.push({ tag: match[3], strip: match[1] === "-" });
      wordStart = true;
      continue;
    }
    if (code.startsWith("$(", cursor.pos)) {
      tokens.push("t-o", "$(");
      cursor.pos += 2;
      substitutions.push(0);
      commandNext = true;
      wordStart = true;
      continue;
    }
    if (ch === "(" || ch === ")") {
      if (ch === ")" && substitutions.length > 0 && substitutions[substitutions.length - 1] === 0) {
        substitutions.pop();
        tokens.push("t-o", cursor.char());
      } else {
        if (substitutions.length > 0) substitutions[substitutions.length - 1] += ch === "(" ? 1 : -1;
        tokens.push(null, cursor.char());
      }
      commandNext = ch === "(";
      wordStart = true;
      continue;
    }
    if ((match = cursor.eat(OPERATOR))) {
      tokens.push("t-o", match[0]);
      commandNext = /^(?:&&|\|\||;;|\|&|[|;&])$/.test(match[0]);
      wordStart = true;
      continue;
    }

    // A word: its first piece decides what the word is.
    const first = wordStart;
    wordStart = false;
    if (first && commandNext) {
      if ((match = cursor.eat(ASSIGNMENT))) {
        tokens.push("t-v", match[0]);
        tokens.push("t-o", cursor.char()); // "="
        readWordRest(cursor, tokens);
        continue; // still in command position after `VAR=value `
      }
      // Only a word with nothing quoted or expanded in it is a command name (`./bin/omega`,
      // `node`); `"$NODE" x` or `$(cmd)` falls through to the pieces below.
      if ((match = cursor.peek(WORD)) && !/['"$`\\]/.test(code[cursor.pos + match[0].length] ?? "")) {
        const word = match[0];
        cursor.pos += word.length;
        const keyword = KEYWORDS.has(word) && word !== "in";
        tokens.push(keyword ? "t-k" : "t-f", word);
        commandNext = COMMAND_NEXT.has(word);
        if (!keyword) lastCommand = word;
        else if (word === "for" || word === "case" || word === "select") lastCommand = word;
        continue;
      }
      commandNext = false;
    }
    if (first && (match = cursor.eat(FLAG))) {
      tokens.push("t-fl", match[0]);
      continue;
    }
    if (first && (match = cursor.eat(OMEGA_NAME))) {
      tokens.push("t-v", match[0]);
      continue;
    }
    if (first && ["for", "case", "select"].includes(lastCommand) && cursor.peek(/in(?=\s|$)/y)) {
      tokens.push("t-k", "in");
      cursor.pos += 2;
      continue;
    }
    readPiece(cursor, tokens);
  }
}

/** One piece of a word: a quote, a variable, an escape, or a run of plain word characters. */
function readPiece(cursor, tokens) {
  const code = cursor.code;
  const ch = code[cursor.pos];
  let match;
  if ((match = cursor.eat(SINGLE_QUOTED))) return tokens.push("t-s", match[0]);
  if (ch === '"') return readDoubleQuoted(cursor, tokens);
  if ((match = cursor.eat(VARIABLE))) return tokens.push("t-v", match[0]);
  if ((match = cursor.eat(BACKTICK))) return tokens.push("t-s", match[0]);
  if ((match = cursor.eat(ESCAPE))) return tokens.push(null, match[0]);
  if ((match = cursor.eat(WORD))) return tokens.push(null, match[0]);
  return tokens.push(null, cursor.char());
}

/** The rest of a word after `NAME=`: every piece up to whitespace or an operator. */
function readWordRest(cursor, tokens) {
  while (!cursor.done() && !/[\s|&;()<>]/.test(cursor.code[cursor.pos])) readPiece(cursor, tokens);
}

/** A double-quoted string; `$VAR`, `${…}` and `$(…)` inside it are variables. */
function readDoubleQuoted(cursor, tokens) {
  const code = cursor.code;
  tokens.push("t-s", cursor.char());
  while (!cursor.done()) {
    let match;
    if (code[cursor.pos] === '"') {
      tokens.push("t-s", cursor.char());
      return;
    }
    if ((match = cursor.eat(DOUBLE_TEXT))) {
      tokens.push("t-s", match[0]);
      continue;
    }
    if (code.startsWith("$(", cursor.pos)) {
      const close = code.indexOf(")", cursor.pos);
      const end = close < 0 ? code.length : close + 1;
      tokens.push("t-v", code.slice(cursor.pos, end));
      cursor.pos = end;
      continue;
    }
    if ((match = cursor.eat(VARIABLE) ?? cursor.eat(BACKTICK))) {
      tokens.push("t-v", match[0]);
      continue;
    }
    tokens.push("t-s", cursor.char()); // a lone `$`
  }
}

/** Heredoc bodies start after the newline that ends their `<<TAG` line. */
function readHeredocBodies(cursor, tokens, heredocs) {
  const code = cursor.code;
  for (const { tag, strip } of heredocs) {
    while (!cursor.done()) {
      const end = code.indexOf("\n", cursor.pos);
      const line = code.slice(cursor.pos, end < 0 ? code.length : end);
      if ((strip ? line.replace(/^\t+/, "") : line) === tag) {
        tokens.push("t-o", line);
        cursor.pos += line.length;
        if (end >= 0) tokens.push(null, cursor.char());
        break;
      }
      tokens.push("t-s", line);
      cursor.pos += line.length;
      if (end >= 0) tokens.push("t-s", cursor.char());
    }
  }
}
