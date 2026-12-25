/**
 * How a Hub entry starts with plain Node. Its files import Omega's packages by their names in Omega's repository
 * (`@omega/<name>`). npm has the same packages under their published names, and a package that npm has under the short
 * name is somebody else's. So the lines printed here always say both names.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/** `names.npm` of release/distribution.json (hub-npm.test.ts compares the two). */
export const PUBLISHED_PREFIX = "@future-agi/omega";
const SHORT_SCOPE = "@omega/";
/** `ship.libraries` of the same file, without the scope. An import of any other package needs an Omega checkout. */
const PUBLISHED_LIBRARIES: ReadonlySet<string> = new Set(
  (
    "memory core sdk studio-protocol studio-ui agent-harness bench browser-tools-provider " +
    "code-worker-adapter gateway model-provider-adapter model-chat-provider " +
    "model-response-provider realtime-adapter realtime-room-provider " +
    "realtime-web-provider realtime-telephony-provider robotics-adapter " +
    "robotics-ros2-provider sandbox-hosted-provider workflow-runtime-adapter " +
    "workflow-local-provider workflow-graph-provider studio-adapter-omega-agents " +
    "langchain-adapter computer-use-provider hub bridge-runtime-node " +
    "studio-adapter-bridge studio agent-server"
  ).split(" "),
);

/** The `@omega/*` package a specifier belongs to (`@omega/core/testing` -> `@omega/core`). */
const packageOf = (specifier: string) => specifier.split("/").slice(0, 2).join("/");

/** The published name of an Omega package, or undefined when npm has no library of it. */
export function publishedName(name: string): string | undefined {
  const short = name.slice(SHORT_SCOPE.length);
  return name.startsWith(SHORT_SCOPE) && PUBLISHED_LIBRARIES.has(short)
    ? `${PUBLISHED_PREFIX}-${short}`
    : undefined;
}

/** A path that every shell takes as one plain word: the lines are copied, and an entry chooses its own file names. */
export const isPlainPath = (value: string) => /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(value);

/** What a package.json says for it: `npm:@future-agi/omega-core@^1`. */
const alias = (published: string) => `npm:${published}@^1`;

function readJson(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The address that npm wrote down for a package it installed into this node_modules. */
function installedFrom(modules: string, name: string): string | undefined {
  const { packages } = readJson(path.join(modules, ".package-lock.json"));
  const entry = (packages as Record<string, { resolved?: unknown }> | undefined)?.[
    `node_modules/${name}`
  ];
  const from = entry?.resolved;
  return typeof from === "string" && /^https?:/.test(from) ? from : undefined;
}

/**
 * Whether the package that `modules` has under this name is Omega's. Where it came from decides, because anybody can
 * write anything into a package.json: a folder outside every node_modules is a checkout that was linked, pnpm links to
 * a folder with the published name, and npm writes down the address. Its own package.json only counts without all that.
 */
function isOmegas(modules: string, name: string): boolean {
  const folder = path.join(modules, name);
  const real = realpathSync(folder);
  const parts = real.split(path.sep);
  const at = parts.lastIndexOf("node_modules");
  if (at === -1) return true;
  const published = publishedName(name);
  if (published === undefined) return false;
  if (real !== path.join(realpathSync(modules), name))
    return parts.slice(at + 1).join("/") === published;
  const from = installedFrom(modules, name);
  return from === undefined
    ? readJson(path.join(folder, "package.json")).name === published
    : from.includes(`/${published}/`);
}

export interface EntryPackages {
  /** Imported packages with no `node_modules/<name>` in the target or above it. */
  readonly missing: string[];
  /** Imported packages whose `node_modules/<name>` is not Omega's. */
  readonly foreign: string[];
}

/** Whether the target finds the packages it imports, and finds Omega's. */
export function entryPackages(target: string, imports: readonly string[]): EntryPackages {
  const missing: string[] = [];
  const foreign: string[] = [];
  for (const name of [...new Set(imports.map(packageOf))]) {
    let dir = path.resolve(target);
    const isHere = () => existsSync(path.join(dir, "node_modules", name, "package.json"));
    while (!isHere() && path.dirname(dir) !== dir) dir = path.dirname(dir);
    const modules = path.join(dir, "node_modules");
    if (!isHere()) missing.push(name);
    else if (!isOmegas(modules, name)) foreign.push(name);
  }
  return { missing, foreign };
}

/**
 * The lines that install what `target` imports and start `file`, or undefined when a package is not on npm or
 * the file has a name that a shell would not take as it is.
 * `npm install` alone is enough for a package that the entry's own package.json names by its published name.
 */
export function startLines(
  target: string,
  names: readonly string[],
  file: string | null,
): string[] | undefined {
  const published = names.map((name) => [name, publishedName(name)] as const);
  if (file === null || !isPlainPath(file) || published.some(([, npm]) => npm === undefined))
    return undefined;
  if (names.length === 0) return [`node ${file}`];
  const asked = readJson(path.join(target, "package.json")).dependencies;
  const has = (name: string, npm: string) =>
    String((asked as Record<string, unknown> | undefined)?.[name] ?? "").startsWith(`npm:${npm}@`);
  const add = published
    .filter(([name, npm]) => !has(name, npm as string))
    .map(([name, npm]) => `"${name}@${alias(npm as string)}"`);
  return [["npm install", ...add].join(" "), `node ${file}`];
}
