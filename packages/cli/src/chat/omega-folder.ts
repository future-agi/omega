import { lstat, readdir, stat } from "node:fs/promises";
import { mkdirSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  LocalSandbox,
  SandboxProtectedPathMutationError,
  type SandboxCommandResult,
} from "@omega/core";
import { omegaHomeDirectory } from "../telemetry/config.js";
import { chatSandboxPolicy, type ChatSandboxPolicyOptions } from "./sandbox-policy.js";

// Omega's own folder (`~/.omega`, or `$OMEGA_HOME`) when chat's workspace is that folder or holds it.

/** The line a command's approval card shows where the command can change Omega's own folder. */
export const OMEGA_FOLDER_LINE = "This command can change Omega's own settings.";

/** The settings in Omega's own folder that Omega does not write while a command runs. */
const SETTINGS = [
  "config.json",
  "chat.config.json",
  "managed-settings.json",
  "permission-profiles.json",
  "approval-rules.key",
  "directory-trust",
  "directory-trust.key",
  "tui-keymap.json",
  "plugins.json",
  "skills",
  "workflows",
];

function realPath(target: string): string {
  const missing: string[] = [];
  for (let existing = path.resolve(target); ; existing = path.dirname(existing)) {
    try {
      return path.join(realpathSync.native(existing), ...missing);
    } catch {
      if (path.dirname(existing) === existing) return path.resolve(target);
      missing.unshift(path.basename(existing));
    }
  }
}

function inside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** A folder of Omega's: its place in the folder above it, and the folder that place leads to. */
function places(folder: string): readonly string[] {
  return [
    ...new Set([
      path.join(realPath(path.dirname(folder)), path.basename(folder)),
      realPath(folder),
    ]),
  ];
}

/** The links on the way to `target`, each at its real place. Who can replace one decides where the way leads. */
export function linksTo(target: string): readonly string[] {
  const links: string[] = [];
  const partsOf = (at: string): string[] => at.split(path.sep).filter((part) => part !== "");
  let at = path.parse(path.resolve(target)).root;
  let parts = partsOf(path.relative(at, path.resolve(target)));
  while (parts.length > 0 && links.length < 40) {
    const next = path.join(at, parts.shift()!);
    try {
      const to = path.resolve(at, readlinkSync(next));
      links.push(next);
      at = path.parse(to).root;
      parts = [...partsOf(path.relative(at, to)), ...parts];
    } catch {
      at = next;
    }
  }
  return links;
}

/** Where the links in this folder lead outside it, and the links on that way: a person may keep `config.json` with their dotfiles. */
function linkedPlaces(folder: string): readonly string[] {
  const own = realPath(folder);
  try {
    return readdirSync(own, { withFileTypes: true })
      .filter((entry) => entry.isSymbolicLink())
      .map((entry) => path.join(own, entry.name))
      .flatMap((link) => [realPath(path.resolve(own, readlinkSync(link))), ...linksTo(link)])
      .filter((place) => !inside(own, place));
  } catch {
    return []; // the folder is not there
  }
}

/** Whether the workspace is the folder Omega uses in this environment. */
function isOmegaFolder(root: string, env: NodeJS.ProcessEnv): boolean {
  return places(omegaHomeDirectory(env)).includes(realPath(root));
}

/**
 * Whether a command run by this sandbox can write to one of these folders. `true` where nothing confines the command's
 * writes (confinement off, full access in a container, no mechanism on this host), where the sandbox's report does not say
 * that the folder is protected, and where a link that leads to it can be replaced.
 */
export function sandboxCanWrite(sandbox: LocalSandbox, folders: readonly string[]): boolean {
  try {
    const shell = sandbox.describeShellWrites();
    if (shell.writeConfinement !== "enforced") return true;
    // Only a folder in a writable root needs this: it can take a tenth of a second.
    let whole: ReturnType<LocalSandbox["describeConfinement"]> | undefined;
    const mounted = () => (whole ??= sandbox.describeConfinement()).shell.mountNamespace;
    const rules = shell.mechanism === "macos-seatbelt" ? shell.kernelRules : undefined;
    const isProtected = (root: string, folder: string): boolean => {
      if (rules !== undefined)
        return [
          ...rules.secretPaths,
          ...rules.toolchainConfigPaths,
          ...rules.statePaths,
          ...rules.readOnlyPaths,
        ].includes(folder);
      const mount = mounted();
      return (
        mount?.enforced === true &&
        // The folders above a hidden path are held in place, those above a read-only one are not.
        (mount.hiddenPaths.includes(folder) ||
          (path.dirname(folder) === root && mount.readOnlyPaths.includes(folder)))
      );
    };
    const roots = shell.writableRoots.map(realPath);
    return folders
      .flatMap((folder) => [...places(folder), ...linksTo(folder)])
      .some((folder) =>
        roots.some(
          (root) => inside(folder, root) || (inside(root, folder) && !isProtected(root, folder)),
        ),
      );
  } catch {
    return true;
  }
}

/**
 * Whether a command chat runs in this workspace with these options can write to Omega's own folder: `~/.omega`, or the
 * folder `$OMEGA_HOME` names. `true` where that cannot be told. The first call in a process asks the host what it can confine.
 */
export function chatCanWriteOmegaFolder(
  workspaceRoot: string,
  options: ChatSandboxPolicyOptions = {},
): boolean {
  try {
    const env = options.env ?? process.env;
    const folders = [omegaHomeDirectory(env), omegaHomeDirectory({ ...env, OMEGA_HOME: "" })];
    return sandboxCanWrite(
      new LocalSandbox(chatSandboxPolicy(workspaceRoot, options)),
      folders.flatMap((folder) => [folder, ...linkedPlaces(folder)]),
    );
  } catch {
    return true;
  }
}

/** Whether this sandbox keeps commands from changing single paths below a folder they can write to. */
function holdsSinglePaths(sandbox: LocalSandbox): boolean {
  try {
    const { shell } = sandbox.describeConfinement();
    return (
      shell.writeConfinement === "enforced" &&
      (shell.mechanism === "macos-seatbelt" || shell.mountNamespace?.enforced === true)
    );
  } catch {
    return false;
  }
}

/** Makes Omega's folder when it is missing directly in the workspace, so that the sandbox can protect it. */
function makeMissingFolder(root: string, folder: string): void {
  if (realPath(path.dirname(folder)) !== root) return;
  try {
    mkdirSync(folder, { mode: 0o700 });
  } catch {
    // It is there, or cannot be made: what the sandbox reports decides.
  }
}

/**
 * What a command's approval card says about Omega's own folder in this workspace, and whether every command asks there:
 * where the workspace is that folder, and where the sandbox protects single paths but not this one, such as a link.
 * `canAsk`: somebody can answer. `ownFolder`: the workspace is that folder, whether or not somebody can answer.
 */
export function omegaFolderQuestion(
  sandbox: LocalSandbox,
  workspaceRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  canAsk = false,
): { readonly lines: readonly string[]; readonly everyTime: boolean; readonly ownFolder: boolean } {
  const folder = omegaHomeDirectory(env);
  const root = workspaceRoot === undefined ? undefined : realPath(workspaceRoot);
  const held = [folder, ...linkedPlaces(folder)];
  if (
    root === undefined ||
    !held.some((entry) =>
      [...places(entry), ...linksTo(entry)].some((place) => inside(root, place)),
    )
  )
    return { lines: [], everyTime: false, ownFolder: false };
  const holds = holdsSinglePaths(sandbox);
  if (holds && canAsk) makeMissingFolder(root, folder);
  const canChange = sandboxCanWrite(sandbox, held);
  const ownFolder = isOmegaFolder(root, env);
  return {
    lines: canChange ? [OMEGA_FOLDER_LINE] : [],
    everyTime: canAsk && (ownFolder || (holds && canChange)),
    ownFolder,
  };
}

/**
 * Whether a file tool's write lands in Omega's own folder: a person is asked each time there. A workspace inside that
 * folder, such as a member's copy of a project, is not meant.
 */
export function writesToOmegaFolder(
  workspaceRoot: string | undefined,
  target: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (workspaceRoot === undefined) return false;
  const omegaFolder = omegaHomeDirectory(env);
  const root = realPath(workspaceRoot);
  const written = places(path.resolve(root, target));
  return [omegaFolder, ...linkedPlaces(omegaFolder)]
    .map(realPath)
    .some(
      (held) =>
        (root === held || !inside(held, root)) && written.some((place) => inside(held, place)),
    );
}

async function fingerprint(target: string): Promise<string> {
  try {
    const info = await lstat(target, { bigint: true });
    if (info.isDirectory()) {
      const entries = await Promise.all(
        (await readdir(target))
          .sort()
          .map(async (name) => `${name}/${await fingerprint(path.join(target, name))}`),
      );
      return `${String(info.mode)}(${entries.join("//")})`;
    }
    const file = info.isSymbolicLink()
      ? await stat(target, { bigint: true }).catch(() => info)
      : info;
    return [info.ino, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs].join(":");
  } catch {
    return "absent";
  }
}

/**
 * Runs `run`, and where the workspace is Omega's own folder reports a changed setting as the sandbox reports a changed
 * protected path: the command has run, and its change stays.
 */
export async function reportingOmegaSettings(
  root: string,
  env: NodeJS.ProcessEnv,
  run: () => Promise<SandboxCommandResult>,
): Promise<SandboxCommandResult> {
  if (!isOmegaFolder(root, env)) return run();
  const fingerprints = (): Promise<string[]> =>
    Promise.all(SETTINGS.map((name) => fingerprint(path.join(root, name))));
  const before = await fingerprints();
  const report = async (result: SandboxCommandResult | undefined): Promise<void> => {
    const after = await fingerprints();
    const changed = SETTINGS.filter((_name, index) => before[index] !== after[index]);
    if (changed.length === 0) return;
    const ran =
      result === undefined ? "the command ran" : `the command ran and exited ${result.exitCode}`;
    throw new SandboxProtectedPathMutationError(
      `Sandbox anti-leak policy detected command mutation of protected path: ${changed.join(", ")} (${ran}; its changes stay)`,
      changed[0]!,
      result,
    );
  };
  let result: SandboxCommandResult;
  try {
    result = await run();
  } catch (error) {
    if (!(error instanceof SandboxProtectedPathMutationError)) await report(undefined);
    throw error;
  }
  await report(result);
  return result;
}
