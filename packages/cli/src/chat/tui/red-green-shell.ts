/**
 * Shell reading for red→green evidence (red-green-evidence.ts) — one concern: how a command line a
 * shell-like tool ran splits into commands, what environment prefix and directory each command has,
 * and which commands are recognised as read-only.
 *
 * It reads the line; it never runs it. Anything it cannot read with confidence is reported as not
 * recognised, so the callers fall back to the strict answer (not a test run, not read-only).
 */
import path from "node:path";

export interface RedGreenToolResult {
  readonly name: string;
  /** The runtime's "the tool executed" flag — NOT the command's outcome (a failing shell is `ok`). */
  readonly ok: boolean;
  readonly detail?: string;
  readonly content?: unknown;
  /** The tool CALL's arguments (a shell's `cwd`, an edit's `path`), when the host has them. */
  readonly arguments?: unknown;
  /** The tool's declared `readOnly` annotation, when the host knows it. */
  readonly readOnly?: boolean;
}

export const SHELL_TOOL = /^(?:terminal_exec|shell|bash|run_command|exec|sh)$/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The command a shell-like tool ran, without its `bash -lc` wrapper. */
export function commandText(result: RedGreenToolResult): string {
  const content = result.content;
  if (isRecord(content)) {
    const evidence = isRecord(content.evidence) ? content.evidence : undefined;
    const line = Array.isArray(evidence?.commandLine) ? evidence.commandLine : content.commandLine;
    if (Array.isArray(line) && line.length > 0 && line.every((part) => typeof part === "string")) {
      const parts = line as string[];
      if (parts.length === 3 && /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh$/u.test(parts[0]!) && /^-l?c$/u.test(parts[1]!)) {
        return parts[2]!.trim();
      }
      return parts.join(" ").trim();
    }
  }
  return (result.detail ?? "").trim();
}

/** Quoted strings and heredoc bodies removed, so operators inside them are not read as shell. */
export function shellSkeleton(command: string): string {
  return command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/gu, "<<HEREDOC")
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/gu, "''");
}

export type ShellOperator = "&&" | "||" | ";" | "|" | "&" | "\n" | "";

export interface ShellPiece {
  /** One simple command's raw text: quotes, redirects and heredoc bodies kept. */
  readonly text: string;
  /** The operator that ends it (`""` for the last piece). */
  readonly next: ShellOperator;
}

/**
 * Split a command line into its simple commands at top-level `&&`, `||`, `;`, `|`, `&` and newlines.
 * Quoted text and heredoc bodies stay inside their command; `2>&1`, `&>` and `>&2` are redirects.
 */
export function splitShellPieces(command: string): ShellPiece[] {
  const pieces: ShellPiece[] = [];
  const heredocs: Array<{ readonly word: string; readonly strip: boolean }> = [];
  let current = "";
  let index = 0;
  const end = (next: ShellOperator): void => {
    pieces.push({ text: current.trim(), next });
    current = "";
  };
  while (index < command.length) {
    const char = command[index]!;
    const rest = command.slice(index);
    if (char === "\\") {
      current += command.slice(index, index + 2);
      index += 2;
      continue;
    }
    const quoted = /^(?:'[^']*'?|"(?:[^"\\]|\\.)*"?)/u.exec(rest);
    if ((char === "'" || char === "\"") && quoted !== null) {
      current += quoted[0];
      index += quoted[0].length;
      continue;
    }
    const heredoc = /^<<(-?)\s*(['"]?)([\w.-]+)\2/u.exec(rest);
    if (heredoc !== null) {
      heredocs.push({ word: heredoc[3]!, strip: heredoc[1] === "-" });
      current += heredoc[0];
      index += heredoc[0].length;
      continue;
    }
    if (char === "\n") {
      let cursor = index + 1;
      for (const { word, strip } of heredocs.splice(0)) {
        while (cursor < command.length) {
          const lineEnd = command.indexOf("\n", cursor);
          const stop = lineEnd === -1 ? command.length : lineEnd;
          const line = command.slice(cursor, stop);
          current += `\n${line}`;
          cursor = stop + 1;
          if ((strip ? line.replace(/^\t+/u, "") : line) === word) break;
        }
      }
      end("\n");
      index = cursor;
      continue;
    }
    const twoChar = rest.slice(0, 2);
    if (twoChar === "&&" || twoChar === "||") {
      end(twoChar);
      index += 2;
      continue;
    }
    if (char === "&" && /[<>]$/u.test(current)) {
      current += char; // `2>&1`, `>&2`
      index += 1;
      continue;
    }
    if (char === "&" && rest[1] === ">") {
      current += "&>"; // `&>file`
      index += 2;
      continue;
    }
    if (char === ";" || char === "|" || char === "&") {
      end(char === "|" ? "|" : char);
      index += char === "|" && rest[1] === "&" ? 2 : 1;
      continue;
    }
    current += char;
    index += 1;
  }
  end("");
  return pieces.filter((piece, position) => piece.text.length > 0 || position < pieces.length - 1);
}

/**
 * The words of one simple command's first line, quotes removed (`''` is an empty word), with its
 * redirects and heredoc markers dropped: `sed -i '' 's/a/b/' f 2>/dev/null` → sed, -i, "", s/a/b/, f.
 */
export function shellWords(text: string): string[] {
  const line = (text.split("\n")[0] ?? "")
    .replace(/<<-?\s*(['"]?)[\w.-]+\1/gu, " ")
    .replace(/\d*>&\d+/gu, " ")
    .replace(/(?<![<>=&-])(?:\d|&)?>>?\|?\s*(?:"[^"]*"|'[^']*'|[^\s;&|<>()]+)/gu, " ")
    .replace(/(?<![<])<\s*(?:"[^"]*"|'[^']*'|[^\s;&|<>()]+)/gu, " ");
  const words: string[] = [];
  let current = "";
  let inWord = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (/\s/u.test(char)) {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
      continue;
    }
    inWord = true;
    if (char === "'") {
      const close = line.indexOf("'", index + 1);
      const stop = close === -1 ? line.length : close;
      current += line.slice(index + 1, stop);
      index = stop;
    } else if (char === "\"") {
      let cursor = index + 1;
      while (cursor < line.length && line[cursor] !== "\"") {
        const escaped = line[cursor] === "\\" && cursor + 1 < line.length;
        current += escaped ? line[cursor + 1] : line[cursor];
        cursor += escaped ? 2 : 1;
      }
      index = cursor;
    } else if (char === "\\" && index + 1 < line.length) {
      current += line[index + 1];
      index += 1;
    } else {
      current += char;
    }
  }
  if (inWord) words.push(current);
  return words;
}

/** `( … )` around the whole line runs it in a subshell: same commands, same exit status. */
export function unwrapSubshell(command: string): string {
  const trimmed = command.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return trimmed;
  const inner = trimmed.slice(1, -1);
  const skeleton = shellSkeleton(inner);
  let depth = 0;
  for (const char of skeleton) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (depth < 0) return trimmed; // `(a) && (b)`: not one wrapping pair
  }
  return depth === 0 ? inner.trim() : trimmed;
}

const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=((?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\])*)(?:\s+|$)/u;

/** A command's leading `VAR=value` assignments (kept verbatim) and the command after them. */
export function splitEnvPrefix(text: string): { readonly env: readonly string[]; readonly rest: string } {
  const env: string[] = [];
  let rest = text.trim();
  for (let match = ENV_ASSIGNMENT.exec(rest); match !== null; match = ENV_ASSIGNMENT.exec(rest)) {
    env.push(`${match[1]}=${match[2]}`);
    rest = rest.slice(match[0].length);
  }
  return { env, rest };
}

/** The directory a plain `cd <dir>` / `pushd <dir>` moves to (`~` for a bare `cd`), else undefined. */
export function cdTarget(text: string): string | undefined {
  const match = /^(?:cd|pushd)(?:\s+("[^"]*"|'[^']*'|[^\s'"-][^\s'"]*))?\s*$/u.exec(text.trim());
  if (match === null) return undefined;
  return (match[1] ?? "~").replace(/^(["'])(.*)\1$/u, "$2");
}

/** The activate script a plain `source <venv>/bin/activate` / `. <venv>/bin/activate` sources. */
export function venvActivation(text: string): string | undefined {
  return /^(?:source|\.)\s+((?:[\w.-]+\/)*bin\/activate)\s*$/u.exec(text.trim())?.[1];
}

/**
 * Where a relative path lands, as a workspace-relative key (`""` is the workspace root). A directory
 * the tracker cannot resolve (`~`, `$VAR`, `-`) becomes an opaque `?…` key that equals only itself.
 */
export function resolveWorkspacePath(base: string, target: string, workspaceRoot?: string): string {
  if (base.startsWith("?")) return `${base}/${target}`;
  if (/^(?:~|-$)|\$/u.test(target)) return `?${target}`;
  const isWindowsAbsolute = (value: string): boolean =>
    (value.length >= 3 && /^[A-Za-z]:/u.test(value) && (value[2] === "\\" || value[2] === "/")) || value.startsWith("\\\\");
  const windows = [workspaceRoot ?? "", base, target].some(isWindowsAbsolute);
  if (windows) {
    const root = workspaceRoot !== undefined && path.win32.isAbsolute(workspaceRoot)
      ? path.win32.resolve(workspaceRoot)
      : "C:\\u0000workspace";
    const absolute = path.win32.resolve(root, base, target);
    if (absolute.toLowerCase() === root.toLowerCase()) return "";
    const prefix = root.endsWith("\\") ? root : `${root}\\`;
    return absolute.toLowerCase().startsWith(prefix.toLowerCase())
      ? absolute.slice(prefix.length).replaceAll("\\", "/")
      : absolute.replaceAll("\\", "/");
  }
  const root = workspaceRoot !== undefined && path.posix.isAbsolute(workspaceRoot)
    ? path.posix.resolve(workspaceRoot)
    : "/\u0000workspace";
  const absolute = path.posix.resolve(root, base, target);
  if (absolute === root) return "";
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return absolute.startsWith(prefix) ? absolute.slice(prefix.length) : absolute;
}

/** The directory a shell call starts in: its `cwd` argument, else the workspace root. */
export function shellStartContext(args: unknown, workspaceRoot?: string): string {
  const cwd = isRecord(args) && typeof args.cwd === "string" ? args.cwd.trim() : "";
  return cwd.length > 0 ? resolveWorkspacePath("", cwd, workspaceRoot) : "";
}

/** Inline interpreter code (`python -c`, `node -e`, `python - <<PY`), which may call any API. */
export const INLINE_PROBE = /^(?:python\d*(?:\.\d+)?|node|ruby|perl)\s+(?:-[cep]\b|-\s*<<|<<)/u;
/** Anything in inline code that could write, delete, spawn or reach code the tracker cannot read. */
const PROBE_RISK = /\b(?:open\w*|write\w*|append\w*|unlink\w*|remove\w*|rename\w*|replace|rmtree|rm\w*|mkdir\w*|makedirs|touch|chmod\w*|truncate\w*|symlink\w*|link\w*|copy\w*|cp\w*|move|system|popen|subprocess|spawn\w*|exec\w*|eval|compile|__import__|importlib|getattr|fork|child_process|createWriteStream|dump|save\w*|to_csv|to_json|to_parquet|savefig|shutil)\b/u;

/** A command whose effect is only to print (inspection, version checks, checkers without a fix mode). */
const READ_ONLY_COMMAND = new RegExp([
  String.raw`^(?:cat|less|more|head|tail|wc|ls|tree|pwd|echo|printf|true|false|which|type|file|stat|du|df|diff|cmp|uniq|cut|tr|nl|column|jq|xxd|od|hexdump|strings|realpath|dirname|basename|readlink|sha\d*sum|md5sum|shasum|date|uname|whoami|id|hostname|nproc|printenv|grep|egrep|fgrep|rg|ag|ack|test|\[|sleep|popd)(?=\s|$)`,
  String.raw`^env$`,
  String.raw`^exit(?:\s+\d+)?$`,
  String.raw`^set\s+[-+][a-zA-Z]+(?:\s+[a-z]+)?$`,
  String.raw`^command -v\s`,
  String.raw`^git (?:diff|status|log|show|blame|grep|ls-files|ls-tree|rev-parse|describe|shortlog|cat-file|add|branch --show-current|remote -v|config --get|stash (?:list|show))(?=\s|$)`,
  String.raw`^(?:node|python\d*(?:\.\d+)?|npm|pnpm|yarn|bun|deno|go|cargo|rustc|pip\d*|ruby|java|javac|tsc|npx) (?:--version|-V|-v|version)$`,
  String.raw`^(?:npm|pnpm|yarn) (?:ls|list|view|why|outdated|config get)(?=\s|$)`,
  String.raw`^pip\d* (?:list|show|freeze)(?=\s|$)`,
  String.raw`^go (?:version|env|list|vet)(?=\s|$)`,
  String.raw`^cargo (?:tree|metadata|check|clippy|build)(?=\s|$)`,
  String.raw`^(?:npx |pnpm exec |yarn )?(?:tsc --noEmit|eslint|prettier --check|ruff check|mypy|pyright|flake8|pylint)(?=\s|$)`,
].join("|"), "u");

/**
 * Is this one simple command recognised as changing nothing? `testRun` answers for test runs,
 * which the evidence tracker reads on their own.
 */
export function isReadOnlyShellPiece(text: string, testRun: (piece: string) => boolean): boolean {
  const { rest } = splitEnvPrefix(text);
  if (rest.length === 0) return false; // a bare assignment changes the shell for what follows
  if (cdTarget(rest) !== undefined || venvActivation(rest) !== undefined || testRun(rest)) return true;
  // A redirect into a file writes it; a command substitution runs a command this reading never sees.
  if (/\$\(|`/u.test(rest)) return false;
  if (/(?<![<>=&-])>/u.test(shellSkeleton(rest).replace(/\d*>&\d+|&?\d*>>?\s*\/dev\/(?:null|stdout|stderr)\b/gu, ""))) return false;
  if (INLINE_PROBE.test(rest)) return !PROBE_RISK.test(rest.replace(/\bopen\s*\(\s*(['"])[^'"]*\1\s*(?:,\s*(['"])r[bt]?\2\s*)?\)/gu, "READ"));
  if (/^sed\s/u.test(rest)) return !/\s-[a-zA-Z]*i|--in-place|[/;}]\s*[we]\b/u.test(rest);
  if (/^awk\s/u.test(rest)) return !/\s-i\b|>|\|\s*"|system|getline/u.test(rest);
  if (/^find\s/u.test(rest)) return !/\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/u.test(rest);
  if (/^sort\s/u.test(rest)) return !/\s-[a-zA-Z]*o|--output/u.test(rest);
  if (/^git diff\b/u.test(rest) && /--output/u.test(rest)) return false;
  if (/(?:eslint|ruff check)\b/u.test(rest) && /--fix/u.test(rest)) return false;
  if (/^cargo (?:check|clippy|build)\b/u.test(rest) && /--fix/u.test(rest)) return false;
  return READ_ONLY_COMMAND.test(rest);
}

/** Commands that print what is there. Builds, checkers and test runs also change nothing, but they are work. */
const LOOK_UP = /^(?:ls|cat|head|tail|wc|pwd|stat|du|df|grep|egrep|fgrep|which|realpath|basename|dirname|echo|printf|nl|cut|sort|find|whoami|uname|git (?:status|diff|log|show|blame|ls-files))(?=\s|$)/u;

/** Did this line only look something up? Narrower than {@link shellCommandIsReadOnly}: a wrong yes skips the check of the turn. */
export function shellCommandOnlyLooks(command: string): boolean {
  const pieces = splitShellPieces(unwrapSubshell(command));
  return pieces.length > 0 && pieces.every(({ text }) =>
    LOOK_UP.test(text) && !/--output|--ext-diff|--textconv|[<>]\(/u.test(text) && isReadOnlyShellPiece(text, () => false));
}

/** Is every simple command of this line recognised as read-only (or a test run)? */
export function shellCommandIsReadOnly(command: string, testRun: (piece: string) => boolean): boolean {
  const pieces = splitShellPieces(unwrapSubshell(command));
  return pieces.length > 0 && pieces.every((piece) => isReadOnlyShellPiece(piece.text, testRun));
}
