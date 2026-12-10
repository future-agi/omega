// The JavaScript a shipped POSIX shell script starts, for load-sites.mjs.
//
// The CLI ships one shell script, apply-bundle-swap.sh, which `omega update --yes` runs through the
// resolver (packages/studio/src/module-scope.ts, execOwnShellScript). A shell script is code too, so the
// release check reads it: every simple command (also inside $(...), `...` and "...$(...)...") is found by a
// small POSIX tokenizer, and a command that starts JavaScript is allowed in exactly two shapes:
//   node -e '<program>'      an inline program in single quotes that names only Node builtins (the program
//                            is read with load-sites.mjs's parser)
//   node "${DIR}/<file>"     a file under the directory the script itself extracted its tarball into (the
//                            variable after `tar -x... -C`): the artifact being installed, which the caller
//                            verified by sha256, never a file of the user's tree; nothing before the file
// Any other JS launcher (npm, npx, pnpm, yarn, corepack, bun, deno, tsx, ...), a shell, eval, `.`/source, a
// command named by an expansion ("${NODE}" x.js, $(command -v node) x.js), a heredoc, or a construct the
// tokenizer cannot follow is a problem: the check fails closed.

const SKIP = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time"]);
const CONTROL = new Set(["for", "case", "esac", "in", "select"]);
const PREFIXES = new Set(["exec", "nohup", "nice", "xargs", "sudo", "doas", "timeout", "stdbuf", "setsid", "builtin"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function base(word) {
  return (word.split("/").pop() ?? "").replace(/\.(?:exe|cmd)$/i, "");
}

/** Index after the `)` closing a `$(` whose body starts at `i`, or -1. */
function closeSubstitution(text, i) {
  let depth = 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") i += 2;
    else if (c === "'") i = text.indexOf("'", i + 1) < 0 ? text.length : text.indexOf("'", i + 1) + 1;
    else if (c === '"') i = closeDouble(text, i + 1) < 0 ? text.length : closeDouble(text, i + 1);
    else if (c === "(") { depth += 1; i += 1; }
    else if (c === ")") { depth -= 1; if (depth === 0) return i + 1; i += 1; }
    else i += 1;
  }
  return -1;
}

/** Index after the `"` closing a double-quoted string whose body starts at `i`, or -1. */
function closeDouble(text, i) {
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") i += 2;
    else if (c === '"') return i + 1;
    else if (c === "$" && text[i + 1] === "(") { const end = closeSubstitution(text, i + 2); if (end < 0) return -1; i = end; }
    else if (c === "`") { const end = text.indexOf("`", i + 1); if (end < 0) return -1; i = end + 1; }
    else i += 1;
  }
  return -1;
}

const lines = (text) => (text.match(/\n/g) ?? []).length;

/** Every simple command in a script: `{ words: [{ raw, value, single }], line }`, and what could not be read. */
export function shellCommands(text, firstLine = 1) {
  const commands = [];
  const problems = [];
  let words = [];
  let word;
  let line = firstLine;
  let commandLine = firstLine;
  const begin = () => { if (word === undefined) { word = { raw: "", value: "", single: false }; if (words.length === 0) commandLine = line; } };
  const endWord = () => { if (word !== undefined) { words.push(word); word = undefined; } };
  const endCommand = () => { endWord(); if (words.length > 0) commands.push({ words, line: commandLine }); words = []; };
  const nested = (body, at) => { const inner = shellCommands(body, at); commands.push(...inner.commands); problems.push(...inner.problems); };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\" && text[i + 1] === "\n") { line += 1; i += 2; }
    else if (c === "\n") { endCommand(); line += 1; i += 1; }
    else if (c === " " || c === "\t") { endWord(); i += 1; }
    else if (c === "#" && word === undefined) { while (i < text.length && text[i] !== "\n") i += 1; }
    else if (c === "<" && text[i + 1] === "<") { problems.push({ line, problem: "a heredoc (<<), which this check does not read" }); i += 2; }
    else if (";&|()".includes(c)) { endCommand(); i += 1; }
    else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) { problems.push({ line, problem: "an unterminated single quote" }); break; }
      begin();
      const body = text.slice(i + 1, end);
      word.single = word.raw === "";
      word.raw += text.slice(i, end + 1);
      word.value += body;
      line += lines(body);
      i = end + 1;
      if (i < text.length && !/[\s;&|()]/.test(text[i])) word.single = false;
    } else if (c === '"') {
      const end = closeDouble(text, i + 1);
      if (end < 0) { problems.push({ line, problem: "an unterminated double quote" }); break; }
      begin();
      const body = text.slice(i + 1, end - 1);
      for (let at = 0; at < body.length; at += 1) {
        if (body[at] === "$" && body[at + 1] === "(") {
          const close = closeSubstitution(body, at + 2);
          nested(body.slice(at + 2, close - 1), line + lines(body.slice(0, at)));
          at = close - 1;
        } else if (body[at] === "`") {
          const close = body.indexOf("`", at + 1);
          nested(body.slice(at + 1, close), line + lines(body.slice(0, at)));
          at = close;
        }
      }
      word.single = false;
      word.raw += text.slice(i, end);
      word.value += body;
      line += lines(body);
      i = end;
    } else if (c === "$" && text[i + 1] === "(") {
      const end = closeSubstitution(text, i + 2);
      if (end < 0) { problems.push({ line, problem: "an unterminated $(" }); break; }
      begin();
      nested(text.slice(i + 2, end - 1), line);
      word.raw += text.slice(i, end);
      word.value += text.slice(i, end);
      line += lines(text.slice(i, end));
      i = end;
    } else if (c === "$" && text[i + 1] === "{") {
      const end = text.indexOf("}", i + 2);
      const body = end < 0 ? "" : text.slice(i + 2, end);
      if (end < 0 || /[$`]/.test(body)) { problems.push({ line, problem: "a parameter expansion this check does not read" }); break; }
      begin();
      word.raw += text.slice(i, end + 1);
      word.value += text.slice(i, end + 1);
      i = end + 1;
    } else if (c === "`") {
      const end = text.indexOf("`", i + 1);
      if (end < 0) { problems.push({ line, problem: "an unterminated backquote" }); break; }
      begin();
      nested(text.slice(i + 1, end), line);
      word.raw += text.slice(i, end + 1);
      word.value += text.slice(i, end + 1);
      line += lines(text.slice(i, end));
      i = end + 1;
    } else { begin(); word.raw += c; word.value += c; i += 1; }
  }
  endCommand();
  return { commands, problems };
}

/** The words a command runs, from its command name on (assignments, keywords and prefixes such as exec dropped). */
function runWords(words) {
  let rest = [...words];
  for (;;) {
    const first = rest[0];
    if (first === undefined) return [];
    if (CONTROL.has(first.raw)) return [];
    if (SKIP.has(first.raw) || ASSIGNMENT.test(first.raw)) { rest = rest.slice(1); continue; }
    if (first.raw === "command") {
      if (["-v", "-V"].includes(rest[1]?.raw)) return [];
      rest = rest.slice(1);
      continue;
    }
    if (first.raw === "env") { rest = rest.slice(1); while (rest[0] && (ASSIGNMENT.test(rest[0].raw) || rest[0].raw.startsWith("-"))) rest = rest.slice(1); continue; }
    if (PREFIXES.has(first.raw)) { rest = rest.slice(1); while (rest[0] && rest[0].raw.startsWith("-")) rest = rest.slice(1); continue; }
    return rest;
  }
}

/**
 * Every place a shell script starts JavaScript or another interpreter: `{ kind, call, argument, line, problem? }`.
 * `scanInline(program, where)` returns the problems of a `node -e` program ([] when it names only builtins);
 * `launchers` and `shells` are load-sites.mjs's JS_LAUNCHERS and SHELLS.
 */
export function shellLoadSites(text, file, { scanInline, launchers, shells }) {
  const { commands, problems } = shellCommands(text);
  const sites = problems.map((entry) => ({ kind: "shell-script-unreadable", call: "sh", argument: "", line: entry.line, problem: `${entry.problem}: the check fails closed` }));
  const extracted = new Set();
  for (const { words } of commands) {
    const run = runWords(words);
    if (run[0]?.raw !== "tar" || !run.slice(1).some((w) => /^-[a-zA-Z]*x/.test(w.raw) || w.raw === "--extract")) continue;
    const target = run[run.findIndex((w) => w.raw === "-C") + 1];
    const variable = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(target?.value ?? "");
    if (variable !== null) extracted.add(variable[1]);
  }
  for (const { words, line } of commands) {
    const run = runWords(words);
    if (run.length === 0) continue;
    const name = base(run[0].value);
    const argument = run.slice(1).map((w) => w.raw).join(" ").slice(0, 160);
    const site = (kind, problem) => sites.push({ kind, call: name, argument, line, ...(problem === undefined ? {} : { problem }) });
    if (/^["']?[$`]/.test(run[0].raw)) {
      site("shell-script-unreadable", `a command named by an expansion (${run[0].raw.slice(0, 60)}), which this check cannot read: the check fails closed`);
    } else if (shells.includes(name) || ["eval", ".", "source"].includes(name)) {
      site("shell-script-shell", `${name} runs a script this check cannot read`);
    } else if (name === "node" || name === "nodejs") {
      const [first, second] = run.slice(1);
      if (["-e", "--eval", "-p", "--print"].includes(first?.raw)) {
        const found = second?.single ? scanInline(second.value, `${file}:${line}`) : ["the program is not one single-quoted literal"];
        site("shell-script-inline-node", found.length === 0 ? undefined : `node ${first.raw}: ${found.join("; ")}`);
      } else {
        const script = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}\/[^$`]+$/.exec(first?.value ?? "");
        site("shell-script-artifact-node", script !== null && extracted.has(script[1]) ? undefined
          : `node may run only a file under the directory this script extracted its tarball into (${[...extracted].map((v) => `\${${v}}`).join(", ") || "none"}), with nothing before it; it runs ${first?.raw ?? "nothing"}`);
      }
    } else if (launchers.includes(name)) {
      site("shell-script-launcher", `${name} starts JavaScript the package does not ship`);
    }
  }
  return sites;
}
