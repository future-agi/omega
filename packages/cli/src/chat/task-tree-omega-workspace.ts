import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Omega's own repository, when it is the workspace the chat runs in, and the names of its own modules.
 *
 * In that workspace a request that names one of its modules in a code-like form ("The chat-command is
 * becoming really big", "Fix the bug in packages/sdk/src/client.ts", "the memory package") or the
 * repository itself ("review all code in this repository") is a request about Omega itself, so it gets
 * Omega's organism-entry coverage (`taskTreeRequestConcernsOmega`). A module name as a bare everyday
 * word ("the core differences", "an API gateway", "memory leaks") is not. In any other workspace the
 * same words are the user's own project and count for nothing.
 */
export interface OmegaRepositoryWorkspace {
  readonly root: string;
  /** Lower-case names of the repository's own modules (see {@link MODULE_DIRECTORIES}). */
  readonly moduleNames: ReadonlySet<string>;
}

/** A workspace root is Omega's repository when these package manifests name these packages. */
const OMEGA_REPOSITORY_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ["packages/cli/package.json", "@omega/cli"],
  ["packages/core/package.json", "@omega/core"],
];

/**
 * Where the module names come from, relative to the root: the top-level directories (`rsi`, `bench`,
 * `hub`), the packages (`memory`, `sdk`, `realtime-adapter`), and the CLI's and the chat's own modules
 * (`chat-command`, `tui`, `task-tree-run`).
 */
const MODULE_DIRECTORIES: readonly string[] = [".", "packages", "packages/cli/src", "packages/cli/src/chat"];

/**
 * Directory names that are everyday words in a request, or what a request asks the chat to USE, rather
 * than a module it is about: "use the society", "use your tools", "research the docs online", "update",
 * "import", and the repository's plumbing (`scripts`, `examples`, `packages`, `src`).
 */
const NOT_MODULE_NAMES: ReadonlySet<string> = new Set([
  "account", "chat", "connect", "dev", "docker", "docs", "doctor", "examples", "experiments", "import",
  "node_modules", "packages", "providers", "release", "schemas", "scripts", "skills", "society", "src",
  "test", "tests", "tools", "update",
]);

/** A request that names the workspace itself: "this repo", "this repository", "our codebase", "this dir". */
const WORKSPACE_SELF_REFERENCE =
  /\b(?:this|our)\s+(?:repo|repository|codebase|code\s?base|monorepo|workspace|project|dir|directory|folder)\b/iu;

function packageName(file: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { readonly name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

function directoryNames(directory: string): readonly string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[a-z0-9]/iu.test(entry.name))
      .map((entry) => entry.name.toLowerCase());
  } catch {
    return [];
  }
}

/**
 * The workspace as Omega's repository, or `undefined` when `root` is not that repository's root (no
 * root, another project, or Omega's repository opened in a subdirectory). Reads two manifests and, for
 * Omega's repository, four directory listings; it never throws.
 */
export function omegaRepositoryWorkspace(root: string | undefined): OmegaRepositoryWorkspace | undefined {
  if (root === undefined || root.trim().length === 0) return undefined;
  const resolved = path.resolve(root);
  if (!OMEGA_REPOSITORY_MARKERS.every(([file, name]) => packageName(path.join(resolved, file)) === name)) {
    return undefined;
  }
  const moduleNames = new Set<string>();
  for (const directory of MODULE_DIRECTORIES) {
    for (const name of directoryNames(path.join(resolved, directory))) {
      if (!NOT_MODULE_NAMES.has(name)) moduleNames.add(name);
    }
  }
  return { root: resolved, moduleNames };
}

/**
 * A path in a request: it starts with `packages/` or `src/`, ends in a file name with an extension, or has
 * three or more segments (`packages/core/src/memory.ts`, `src/chat/tui`, `rsi/README.md`); "memory/CPU" is
 * not one.
 */
const PATH_TOKEN = /(?:\.{1,2}\/)?[a-z0-9_@.-]+(?:\/[a-z0-9_@.-]+)+/gu;
/** "the memory package", "the chat-command module", "the rsi directory". */
const NAMED_MODULE = /\bthe\s+([a-z0-9][a-z0-9_-]*)\s+(?:package|module|directory)\b/gu;
/** A hyphenated word ("chat-command", "task-tree-run"), which counts when it is a module's name. */
const HYPHENATED_WORD = /\b[a-z0-9]+(?:-[a-z0-9]+)+\b/gu;

function pathSegments(token: string): readonly string[] | undefined {
  const segments = token.replace(/\.+$/u, "").replace(/^\.{1,2}\//u, "").split("/").filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1] ?? "";
  const isPath = segments[0] === "packages" || segments[0] === "src" || segments.length >= 3 || /\.[a-z0-9]{1,6}$/u.test(last);
  return isPath ? segments.map((segment) => segment.replace(/\.[a-z0-9]{1,6}$/u, "")) : undefined;
}

/**
 * Whether `task` names Omega's repository or one of its modules, for a chat whose workspace is
 * `workspace`. A module counts only in a code-like form: a path that has its name as a segment (the
 * `core` of "packages/core/src/memory.ts"), its hyphenated name ("chat-command"), or "the <name>
 * package|module|directory" ("the memory package"); `@omega/<name>` counts in any workspace
 * (`taskTreeRequestConcernsOmega`). A bare everyday word that is also a module name ("core", "memory",
 * "gateway", "hub", "cli", "sdk", "bench") does not count, and neither does a request that names no
 * module ("fix the bridge fast"). Always false outside Omega's repository.
 */
export function requestNamesOmegaRepositoryModule(task: string, workspace: OmegaRepositoryWorkspace | undefined): boolean {
  if (workspace === undefined) return false;
  if (WORKSPACE_SELF_REFERENCE.test(task)) return true;
  const text = task.toLowerCase().replace(/[`'"\u2018\u2019\u201c\u201d]/gu, "");
  const isModule = (name: string | undefined): boolean => name !== undefined && workspace.moduleNames.has(name);
  return [...text.matchAll(PATH_TOKEN)].some((match) => pathSegments(match[0])?.some(isModule) === true) ||
    [...text.matchAll(NAMED_MODULE)].some((match) => isModule(match[1])) ||
    [...text.matchAll(HYPHENATED_WORD)].some((match) => isModule(match[0]));
}
