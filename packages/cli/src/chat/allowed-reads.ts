import { readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createForbiddenNameTest,
  isPathInsideRoot,
  type LocalSandbox,
  type SandboxAntiLeakPolicy,
  type SandboxCommandInspection,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { connectBaseHomeDir, connectHomeDir } from "../connect/store.js";
import { loadManagedSettings } from "./managed-settings.js";
import { chatOmegaVaultPaths } from "./sandbox-policy.js";

// `sandbox.allowRead` in the person's own config.json: protected names and paths the agent may read.

type Env = Record<string, string | undefined>;

const isPath = (entry: string): boolean => entry.includes("/") || entry.includes(path.sep);

/** Why an entry of `sandbox.allowRead` counts for nothing, or undefined when it is one name or one path. */
export function allowReadProblem(entry: unknown): string | undefined {
  if (typeof entry !== "string" || entry.trim() === "") return "is not a name or a path";
  if (entry.split(/[\\/]/u).includes(".omega"))
    return "is in Omega's own folder, which stays closed";
  if (isPath(entry))
    return entry.includes("*") ? "has a * in a path; list the file itself" : undefined;
  try {
    createForbiddenNameTest([entry]);
    return undefined;
  } catch {
    return "is not one name, such as .env.local or .env.*, and not a path";
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const settingsFile = (env: Env): string =>
  path.join(connectHomeDir(env as NodeJS.ProcessEnv), "config.json");

/** What the person listed, and whether their settings are under `chat`, as the chat reads that file. */
function personsList(env: Env): {
  readonly entries: readonly string[];
  readonly nested: boolean;
  readonly hasSandbox: boolean;
} {
  try {
    const raw = record(JSON.parse(readFileSync(settingsFile(env), "utf8")) as unknown) ?? {};
    const chat = record(ownField(raw, "chat"));
    const sandbox = record(ownField(chat ?? raw, "sandbox"));
    const listed = ownField(sandbox ?? {}, "allowRead");
    const entries = Array.isArray(listed) ? (listed as readonly unknown[]) : [];
    return {
      entries: entries.filter((entry): entry is string => allowReadProblem(entry) === undefined),
      nested: chat !== undefined,
      hasSandbox: sandbox !== undefined,
    };
  } catch {
    return { entries: [], nested: false, hasSandbox: false };
  }
}

/** `target` with the links on its way resolved, as far as it exists. */
function realPlace(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realPlace(parent), path.basename(target));
  }
}

/** Whether a path, as written below `root`, leads into the `.omega` there or into one of `omegaFolders`. */
function omegaFolderTest(
  root: string,
  omegaFolders: readonly string[],
): (written: string) => boolean {
  const closed = [path.join(root, ".omega"), ...omegaFolders].flatMap((folder) => [
    folder,
    realPlace(folder),
  ]);
  return (written) => {
    const place = path.resolve(root, written);
    const places = [place, path.resolve(realPlace(root), path.relative(root, place))];
    return closed.some((folder) => places.some((at) => isPathInsideRoot(folder, at)));
  };
}

/** Whether the person can list this protected path: not Git's folder, and a folder of keys below the root has a way of its own (read-root-sandbox.ts). */
function canBeListed(protectedPath: string): boolean {
  const parts = protectedPath.split(path.sep);
  if (path.isAbsolute(protectedPath) || parts.includes(".git") || parts.includes(".."))
    return false;
  return parts.length === 1 || parts.at(-1) !== ".ssh";
}

/** What to put where, so that these protected paths are listed too. Undefined when all of them are. */
function howToList(env: Env, protectedPaths: readonly string[]): string | undefined {
  const { entries, nested, hasSandbox } = personsList(env);
  const missing = protectedPaths.filter(
    (protectedPath) =>
      !entries.some((entry) =>
        isPath(entry)
          ? path.normalize(entry) === protectedPath
          : createForbiddenNameTest([entry])(path.basename(protectedPath)),
      ),
  );
  if (missing.length === 0) return undefined;
  const list = [...entries, ...missing.map(entryFor)];
  const allowRead = `"allowRead": [${list.map((entry) => JSON.stringify(entry)).join(", ")}]`;
  // A second "sandbox" would replace the one that is there.
  const setting = hasSandbox ? allowRead : `"sandbox": {${allowRead}}`;
  const place = [hasSandbox ? '"sandbox" ' : "", nested ? '"chat" ' : ""].filter(
    (part) => part !== "",
  );
  const under = place.length === 0 ? "" : `under ${place.join("in ")}`;
  const base = connectBaseHomeDir(env as NodeJS.ProcessEnv);
  const home = (env["OMEGA_HOME"] ?? "").trim() === "" ? "~/.omega" : "$OMEGA_HOME";
  const file = [home, ...path.relative(base, settingsFile(env)).split(path.sep)].join("/");
  return `put ${setting} ${under}in ${file}`;
}

/** What a script with full access may use, and any command could in 1.9.0. */
const isOpenToScripts = (protectedPath: string): boolean =>
  canBeListed(protectedPath) && protectedPath !== ".env" && isEnvFile(path.basename(protectedPath));

/** The entry that lists one protected path and no other. */
const entryFor = (protectedPath: string): string =>
  protectedPath.includes(path.sep) ? protectedPath.split(path.sep).join("/") : `./${protectedPath}`;

/** What the entries for these paths open: one of a folder opens all of it. */
const whatOpens = (root: string, protectedPaths: readonly string[]): string =>
  protectedPaths.some((entry) =>
    statSync(path.resolve(root, entry), { throwIfNoEntry: false })?.isDirectory(),
  )
    ? "everything in this folder"
    : "it";

/** The sentence a refused read of a file ends with: the setting that allows it, with the text to add. */
function howToAllow(env: Env, root: string, protectedPath: string): string | undefined {
  const list = canBeListed(protectedPath) ? howToList(env, [protectedPath]) : undefined;
  if (list === undefined) return undefined;
  return `To let the agent read ${whatOpens(root, [protectedPath])}, ${list}`;
}

/** How a command that was refused, or is asked about, for a protected file can run after all. `whenListed`: listing the file is enough. */
export interface CommandWayOut {
  readonly text: string;
  readonly whenListed: boolean;
}

const FULL_ACCESS = "`--dangerously-allow-all-tools`";
const protectedPathsIn = ({ refusal, unresolved }: SandboxCommandInspection): readonly string[] =>
  refusal === undefined
    ? unresolved.flatMap((entry) => (entry.path === undefined ? [] : [entry.path]))
    : (/protected path: (.+?)(?=$| \(|\. )/u.exec(refusal)?.slice(1) ?? []);

/** After a `cd`, a `.env` is judged from the top folder too, so its entry comes with the one the person means. Says so, and the narrower way. */
function opensTopEnvToo(listed: readonly string[], line: string): string {
  if (!listed.includes(".env")) return "";
  const cd = /(?:^|[\s;&|(])(?:cd|pushd)\s/u.exec(line);
  const rest = cd === null ? "" : line.slice(cd.index + cd[0].length);
  if (!/[\s='"<]\.env(?=$|[\s;&|)'"])/u.test(rest)) return "";
  const other = listed.find((entry) => entry !== ".env" && path.basename(entry) === ".env");
  const file = other === undefined ? "FOLDER/.env" : entryFor(other);
  const run = `\`node --env-file=${file} ${path.posix.dirname(file)}/app.js\``;
  return other === undefined
    ? `. That opens the .env at the top to the agent. For a .env in another folder, name the file from the top folder, as in ${run}`
    : `. That opens the .env at the top to the agent too. To keep it closed, list only "${file}" and name the file from the top folder, as in ${run}`;
}

/** What the sandbox itself says the command would do with the protected files it names in `sandbox.allowRead`, in words. `asksAnyway`: the gate asks about it for a reason of its own. */
export async function commandWayOut(
  sandbox: LocalSandbox,
  command: Parameters<LocalSandbox["inspectCommand"]>[0],
  inspection: SandboxCommandInspection,
  env: Env = process.env,
  asksAnyway = false,
): Promise<CommandWayOut | undefined> {
  if (protectedPathsIn(inspection).length === 0) return undefined;
  if (loadManagedSettings(env as NodeJS.ProcessEnv).settings.sandbox?.disableAllowRead === true)
    return undefined;
  const root = sandbox.root;
  const isOmegas = omegaFolderTest(root, chatOmegaVaultPaths(root, env));
  const listed: string[] = [];
  let then = inspection;
  for (let round = 0; round < 4; round += 1) {
    const found = protectedPathsIn(then).filter((entry) => !listed.includes(entry));
    if (found.length === 0) break;
    // No further check of the command, which can take long, changes that this one cannot be listed.
    if (!found.every((entry) => canBeListed(entry) && !isOmegas(entry))) return undefined;
    listed.push(...new Set(found));
    then = await sandbox.inspectCommand(command, listed.map(entryFor));
  }
  const list = howToList(env, listed);
  const also = list === undefined ? "" : opensTopEnvToo(listed, (command.args ?? []).join(" "));
  const left = protectedPathsIn(then);
  const areOpenToScripts = listed.every(isOpenToScripts);
  const wasRefused = inspection.refusal !== undefined;
  if (then.refusal === undefined && left.length === 0) {
    if (list === undefined) return undefined;
    // Another part of the command asks for a reason of its own, whether the file is listed or not.
    if (asksAnyway || then.unresolved.length > 0)
      return wasRefused
        ? {
            text: `To let the agent read ${whatOpens(root, listed)}, ${list}; the command then asks first${also}`,
            whenListed: false,
          }
        : undefined;
    const as190 = areOpenToScripts ? "; the command then works as in 1.9.0" : "";
    return {
      text: `To let the agent read ${whatOpens(root, listed)}, ${list}${as190}${also}`,
      whenListed: true,
    };
  }
  if (then.refusal !== undefined) {
    if (left.length === 0 || !areOpenToScripts) return undefined;
    const text = `The agent may not change this file in a chat; a script may, with full access (${FULL_ACCESS})`;
    return { text, whenListed: false };
  }
  // A command that is asked about already needs no entry for that.
  const inChat = wasRefused && list !== undefined ? list : undefined;
  const text = areOpenToScripts
    ? `The command may also change the file, so a script needs full access for it (${FULL_ACCESS})${inChat === undefined ? "" : `. In a chat, ${inChat}, and it asks first`}`
    : `The command may also change the file${inChat === undefined ? "" : `. ${inChat.replace(/^p/u, "P")}, and it asks first`}; a script needs full access too (${FULL_ACCESS})`;
  return { text: inChat === undefined ? text : `${text}${also}`, whenListed: false };
}

/** For the person's own line: the inspection without the question about `.env.<name>` files, and a `.env` in a subfolder, that the command only has a program load. */
export async function withoutLoadedEnvFiles(
  sandbox: LocalSandbox,
  command: Parameters<LocalSandbox["inspectCommand"]>[0],
  inspection: SandboxCommandInspection,
  env: Env = process.env,
): Promise<SandboxCommandInspection> {
  const named = inspection.refusal === undefined ? protectedPathsIn(inspection) : [];
  if (named.length === 0) return inspection;
  const isOmegas = omegaFolderTest(sandbox.root, chatOmegaVaultPaths(sandbox.root, env));
  if (!named.every((entry) => isOpenToScripts(entry) && !isOmegas(entry))) return inspection;
  const listed = await sandbox.inspectCommand(command, named.map(entryFor));
  if (listed.refusal !== undefined || protectedPathsIn(listed).length > 0) return inspection;
  return {
    ...inspection,
    unresolved: inspection.unresolved.filter((entry) => entry.path === undefined),
  };
}

/** A refusal or a question with the way out after it. */
export const withWayOut = (said: string, way: CommandWayOut | undefined): string =>
  way === undefined ? said : `${said.replace(/\.$/u, "")}. ${way.text}`;

/**
 * The reads the person allowed in their own settings, for the sandboxes of chat, web and society members. A project's file
 * has no part in it, and a company's policy can turn it off (`sandbox.disableAllowRead`). `protectedNames` are the names
 * protected in the root folder by their place, so that listing one of them allows that file too. An entry that leads into
 * one of `omegaFolders`, however it is written, counts for nothing.
 */
export function personAllowedReads(
  protectedNames: readonly string[],
  root: string,
  omegaFolders: readonly string[],
  env: Env = process.env,
): Pick<SandboxAntiLeakPolicy, "allowedReads" | "readRefusalHint"> {
  if (loadManagedSettings(env as NodeJS.ProcessEnv).settings.sandbox?.disableAllowRead === true)
    return {};
  const isOmegas = omegaFolderTest(root, omegaFolders);
  const allowedReads = personsList(env).entries.flatMap((entry) => {
    if (!isPath(entry)) return protectedNames.includes(entry) ? [entry, `./${entry}`] : [entry];
    const listed = entry.startsWith("~/") ? path.join(os.homedir(), entry.slice(2)) : entry;
    return isOmegas(listed) ? [] : [listed];
  });
  return {
    ...(allowedReads.length > 0 ? { allowedReads } : {}),
    readRefusalHint: (protectedPath) =>
      isOmegas(protectedPath) ? undefined : howToAllow(env, root, protectedPath),
  };
}

const ENV_FILES: readonly string[] = [".env", ".env.*"];
const isEnvFile = createForbiddenNameTest(ENV_FILES);

/** The names a script with full access finds protected: without `.env` in a subfolder and `.env.local`, which it may use. */
export function namesForFullAccessScript(names: readonly string[]): readonly string[] {
  return names.filter((name) => !ENV_FILES.includes(name));
}

/** Whether one of these entries opens a protected name that holds `token`, so that a check of a line's text for it must go. */
export function opensNameWith(
  token: string,
  allowedReads: readonly string[] | undefined,
  protectedNames: readonly string[],
): boolean {
  const isProtected = createForbiddenNameTest([...protectedNames, ...ENV_FILES]);
  return (allowedReads ?? []).some((entry) =>
    entry
      .split(/[\\/]/u)
      .some((part) => part.includes(token) && (isProtected(part) || part === ".env.*")),
  );
}

const NAMED_FILES = 5;

/**
 * Tells `write` about each such file in `root` that a path or a command line names, once each and for the first few. The
 * root's own `.env` stays refused.
 */
export function envFileNotice(
  root: string,
  write: (line: string) => void,
): (text: string, cwd?: string) => void {
  const told = new Set<string>();
  return (text, cwd = root) => {
    for (const word of text.split(/[\s'"`=;|&<>(){},:]+/u)) {
      if (word === "" || /[*?[$]/u.test(word)) continue;
      const file = path.relative(root, path.resolve(root, cwd, word));
      if (file.startsWith("..") || path.isAbsolute(file) || !file.split(path.sep).some(isEnvFile))
        continue;
      if (file === ".env" || told.has(file)) continue;
      told.add(file);
      if (told.size <= NAMED_FILES)
        write(
          `omega chat: ${JSON.stringify(file)} can hold secrets; full access lets this run use it.\n`,
        );
      else if (told.size === NAMED_FILES + 1)
        write("omega chat: this run uses more files that can hold secrets; they are not listed.\n");
    }
  };
}
