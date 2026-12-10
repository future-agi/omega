/**
 * READING TYPESCRIPT SOURCE WELL ENOUGH TO FOLLOW A DISPATCH.
 *
 * `dispatch-inventory.ts` answers "what will the CLI execute?" by reading main() and the command
 * modules it hands off to. That question needs a handful of primitives — find a function's body,
 * follow a name to the module it is imported from, read the literals out of a set — and getting them
 * wrong is how a reader goes quietly blind, so they live here on their own, with the traps they fell
 * into written down.
 *
 * Regex over source, deliberately: the alternative is a TypeScript-compiler dependency in a guard
 * that has to keep working when the compiler is not installed for a test run, and every shape this
 * reader cannot handle is REPORTED by its caller rather than skipped (`unread` in `readDispatch`).
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Source text, read once per file: the dispatch walk revisits the same modules many times. */
const sources = new Map<string, string>();
export function read(file: string): string {
  const cached = sources.get(file);
  if (cached !== undefined) return cached;
  const text = readFileSync(file, "utf8");
  sources.set(file, text);
  return text;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * The same text with every string, template and comment blanked out, so a brace inside one cannot
 * be counted as structure.
 *
 * This is not a nicety. `omega mcp add-json <name> '{…}'` lives in a usage string inside
 * `mcpCommand`, and counting that brace made the function's body impossible to find: the reader
 * silently returned nothing for `mcp`, `account`, `model` and two more families, each with a full
 * set of subcommands nobody was guarding. Blanking preserves LENGTH and newlines, so every index
 * still points at the same character of the original.
 *
 * Where it can be fooled: a REGEX literal that contains a quote or a brace (`/["{]/`) reads as a
 * string starting. That shows up as a function body the reader cannot find, which
 * `dispatch-command-coverage.test.ts` catches as a family whose help advertises commands the
 * dispatch read none of — loudly, not quietly.
 */
const masked = new Map<string, string>();

export function withoutLiterals(text: string): string {
  const cached = masked.get(text);
  if (cached !== undefined) return cached;
  // split("") and not [...text]: UTF-16 code units keep every index aligned with the original.
  const out = text.split("");
  type State = "code" | "'" | '"' | "`" | "//" | "/*";
  let state: State = "code";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    const next = text[index + 1] ?? "";
    if (state === "code") {
      if (char === "'" || char === '"' || char === "`") state = char;
      // The OPENING slash is blanked with the rest of the comment. Leaving it behind made a comment
      // into a `/` that is neither code nor whitespace, and `switch (/* which one */ command)` then
      // matched no switch pattern at all — invisible AND quiet, the one failure mode the readers
      // above this line exist to prevent (GATE-RW-214 round 4). A comment is whitespace to a reader
      // of STRUCTURE; the closing `*/` was already blanked, so this only makes the two ends agree.
      else if (char === "/" && (next === "/" || next === "*")) {
        out[index] = " ";
        state = next === "/" ? "//" : "/*";
      }
      continue;
    }
    if (state === "//") {
      if (char === "\n") state = "code";
      else out[index] = " ";
      continue;
    }
    if (state === "/*") {
      if (char === "*" && next === "/") {
        out[index] = " ";
        out[index + 1] = " ";
        index += 1;
        state = "code";
      } else if (char !== "\n") out[index] = " ";
      continue;
    }
    // Inside a string or template: blank it, honour escapes, and stop at the closing quote.
    if (char === "\\") {
      out[index] = " ";
      out[index + 1] = " ";
      index += 1;
      continue;
    }
    if (char === state) {
      state = "code";
      continue;
    }
    if (char !== "\n") out[index] = " ";
  }
  const result = out.join("");
  masked.set(text, result);
  return result;
}

/** The `{ … }` block that starts at or after `from`, brace-matched over code only. */
export function blockAt(text: string, from: number): string | undefined {
  const structure = withoutLiterals(text);
  const open = structure.indexOf("{", from);
  if (open < 0) return undefined;
  let depth = 0;
  for (let index = open; index < structure.length; index += 1) {
    if (structure[index] === "{") depth += 1;
    else if (structure[index] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open, index + 1);
    }
  }
  return undefined;
}

/**
 * The index of the `)` that closes the `(` at `open`, counted over code only.
 *
 * The dispatch reader used to find a condition with `if\s*\(([^{;]*?)\)\s*\{` — a pattern that can
 * only END at a brace, so `if (verb === "oauth") return await osConnectorOAuth(rest.slice(1), io);`
 * (os-command.ts:286) matched NOTHING: no command, and no report that anything was skipped
 * (GATE-RW-214). Matching the paren instead makes the condition readable whatever follows it.
 */
export function closingParen(structure: string, open: number): number | undefined {
  let depth = 0;
  for (let index = open; index < structure.length; index += 1) {
    if (structure[index] === "(") depth += 1;
    else if (structure[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

/**
 * The statement or block a branch guards, starting at `from` (just past the condition's `)`).
 *
 * `{ … }` when there is one, and otherwise the single statement a braceless branch guards — to the
 * first `;` outside any bracket, or to the end of the line when the statement carries none. The
 * caller reads handoffs out of whatever comes back, so `return await osConnectorApiKey(rest.slice(1),
 * io);` hands over its argv exactly as a braced body would.
 */
export function consequentAt(text: string, from: number): string {
  const structure = withoutLiterals(text);
  let cursor = from;
  while (cursor < structure.length && /\s/u.test(structure[cursor] ?? "")) cursor += 1;
  if (structure[cursor] === "{") return blockAt(text, cursor) ?? "";
  let depth = 0;
  for (let index = cursor; index < structure.length; index += 1) {
    const char = structure[index] ?? "";
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") {
      // A `)` that closes nothing we opened ends the statement: `foo(x ? a : b)` has no `;` of its own.
      if (depth === 0) return text.slice(cursor, index);
      depth -= 1;
    } else if (char === ";" && depth === 0) return text.slice(cursor, index + 1);
    else if (char === "\n" && depth === 0 && index > cursor) return text.slice(cursor, index);
  }
  return text.slice(cursor);
}

/**
 * Where a function's BODY starts, given where its declaration starts.
 *
 * Not simply the next `{`: `memoryCommand(args, io: MemoryCommandIo = { stdout: process.stdout })`
 * puts an object INSIDE its parameter list, and reading that as the body is how a first cut of this
 * reader saw sixty-five commands and not one of their subcommands. So the parameter list is walked to
 * its closing paren first, and the body brace is the one whose only company after that paren is a
 * return type (`: void`, `: Promise<number>`, `: value is CompletionShell`) or an arrow.
 */
const AFTER_PARAMETERS = /^\s*(?:=>)?\s*(?::\s*[^{}=]*)?\s*$/u;

export function bodyStartOf(text: string, from: number): number | undefined {
  const structure = withoutLiterals(text);
  const open = structure.indexOf("(", from);
  if (open < 0) return undefined;
  let depth = 0;
  let cursor = open;
  for (; cursor < structure.length; cursor += 1) {
    if (structure[cursor] === "(") depth += 1;
    else if (structure[cursor] === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  for (let index = cursor + 1; index < structure.length; index += 1) {
    if (structure[index] !== "{") continue;
    if (AFTER_PARAMETERS.test(structure.slice(cursor + 1, index))) return index;
    return undefined;
  }
  return undefined;
}

/** A function's signature and body, by name, in one source text. */
export function functionOf(text: string, name: string): { signature: string; body: string } | undefined {
  const escaped = escapeRegExp(name);
  for (const pattern of [
    new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`, "u"),
    new RegExp(`(?:export\\s+)?const\\s+${escaped}\\s*[:=]`, "u")
  ]) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const bodyStart = bodyStartOf(text, match.index);
    if (bodyStart === undefined) continue;
    const body = blockAt(text, bodyStart);
    if (body === undefined) continue;
    return { signature: text.slice(match.index, bodyStart), body };
  }
  return undefined;
}

/** The module specifier a name is imported from, static or dynamic (`await import("…")`). */
export function importedFrom(text: string, name: string, block: string): { module: string; exported: string } | undefined {
  for (const match of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"([^"]+)"/gu)) {
    for (const raw of (match[1] ?? "").split(",")) {
      const entry = raw.trim().replace(/^type\s+/u, "");
      if (entry.length === 0) continue;
      const [exported, alias] = entry.includes(" as ")
        ? entry.split(" as ").map((part) => part.trim())
        : [entry, entry];
      if (alias === name) return { module: match[2] ?? "", exported: exported ?? name };
    }
  }
  for (const match of block.matchAll(/\{([^}]*)\}\s*=\s*await import\("([^"]+)"\)/gu)) {
    const names = (match[1] ?? "").split(",").map((part) => part.trim());
    if (names.includes(name)) return { module: match[2] ?? "", exported: name };
  }
  // A module-level binding filled before its users run (cli-main's bench family and lazy family handlers, #12848):
  // `let { a, b } = {} as typeof import("./x.js");` names x as the module those functions come from.
  for (const match of text.matchAll(/let\s*\{([^}]*)\}\s*=\s*\{\}\s*as\s+typeof\s+import\("([^"]+)"\)/gu)) {
    const names = (match[1] ?? "").split(",").map((part) => part.trim());
    if (names.includes(name)) return { module: match[2] ?? "", exported: name };
  }
  return undefined;
}

/** The file a relative module specifier resolves to inside this package, if any. */
export function moduleFile(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = specifier.replace(/\.js$/u, "");
  for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
    const resolved = path.normalize(path.join(path.dirname(from), candidate));
    if (existsSync(resolved)) return resolved;
  }
  return undefined;
}

export interface ResolvedFunction {
  readonly file: string;
  readonly signature: string;
  readonly body: string;
}

/** A function referenced from `file`, followed through relative imports into this package. */
export function resolveFunction(file: string, name: string, block: string): ResolvedFunction | undefined {
  const text = read(file);
  const local = functionOf(text, name);
  if (local !== undefined) return { file, ...local };
  const imported = importedFrom(text, name, block);
  if (imported === undefined) return undefined;
  const target = moduleFile(file, imported.module);
  return target === undefined ? undefined : resolveFunction(target, imported.exported, "");
}

/** The quoted literals of `const NAME = new Set([…])` / `= […]`, in this module or one it imports. */
export function literalsOfConstant(file: string, name: string, hops = 1): string[] {
  const text = read(file);
  const declaration = new RegExp(
    `(?:export\\s+)?const\\s+${escapeRegExp(name)}\\s*(?::[^=]*)?=\\s*(?:new Set\\s*\\()?\\[([^\\]]*)\\]`,
    "u"
  ).exec(text);
  if (declaration !== null) {
    return [...(declaration[1] ?? "").matchAll(/"([^"]+)"/gu)].map((hit) => hit[1] ?? "");
  }
  if (hops <= 0) return [];
  const imported = importedFrom(text, name, "");
  if (imported === undefined) return [];
  const target = moduleFile(file, imported.module);
  return target === undefined ? [] : literalsOfConstant(target, imported.exported, hops - 1);
}

/**
 * The command names a set or predicate in the command position stands for.
 *
 * `PROCESS_CONTROL_VERBS.has(verb)` is a constant this module can read; `isCompletionShell(sub)` is a
 * function whose body names one (`COMPLETION_SHELLS.includes(value)`), so the walk is two steps at
 * most and returns empty — which is a red `unread` entry — rather than guessing.
 */
export function literalsOfPredicate(file: string, identifier: string): string[] {
  const direct = literalsOfConstant(file, identifier);
  if (direct.length > 0) return direct;
  const resolved = resolveFunction(file, identifier, "");
  if (resolved === undefined) return [];
  const inline = [...resolved.body.matchAll(/"([^"]+)"/gu)].map((hit) => hit[1] ?? "");
  if (inline.length > 0) return inline;
  for (const reference of resolved.body.matchAll(/\b([A-Z][A-Z0-9_]+)\b/gu)) {
    const literals = literalsOfConstant(resolved.file, reference[1] ?? "");
    if (literals.length > 0) return literals;
  }
  return [];
}
