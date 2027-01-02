import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  type SandboxBoundedDirectoryListing,
  type SandboxBoundedListEntriesOptions,
  type SandboxDirectoryEntry,
  type SandboxListEntriesOptions,
  type SandboxSearchProtection
} from "@omega/core";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { SPAWN_OBSERVER, type ObservedCommand } from "../second-signal.js";
import { keepingResult } from "./kept-result.js"; import { withWordsForModel } from "./refusal-words.js"; import { CHAT_FORBIDDEN_PATHS, chatOmegaVaultPaths, chatSandboxPolicy, resolveEffectiveChatShellConfinement, type ChatSandboxPolicyOptions } from "./sandbox-policy.js";
import { startToolWait } from "./tool-wait.js";
import { saysLeftOut } from "./yes-kinds.js";
import type { SandboxRunCommand } from "@omega/core";
import { commandApprovalPrefix } from "./operator-state.js";
import { withChangedRun } from "./changed-run.js"; import { passingOverOwnStores } from "./own-stores.js"; import { LEFT_OUT_OF_SEARCHES, searchesLeaveOut } from "./searches-leave-out.js";
import { withOpenedFiles } from "./opened-files.js";
import { hasYesToLine, withYesToLine } from "./unfinished-line.js";

const FILESYSTEM_ROOT = path.parse(process.cwd()).root;

export interface ReadRootSandboxOptions {
  readonly primaryRoot: string;
  readonly getExtraReadDirs?: () => readonly string[];
  /** Session-scoped roots granted file-tool writes by the operator. */
  readonly getExtraWritableDirs?: () => readonly string[];
  readonly containerFullAccess?: boolean;
  /** The operator gave this chat full access in a trusted directory. */
  readonly fullAccess?: boolean;
  readonly policyOptions?: ChatSandboxPolicyOptions;
  /** Named values selected for this chat session. Values never come from project files. */
  readonly chatSecretEnv?: Readonly<Record<string, string>>;
}

export class ReadRootSandbox extends LocalSandbox {
  readonly primaryRoot: string;
  /** Names this sandbox for a person's yes to a line (`unfinished-line.ts`); it gives nothing by itself. */
  readonly lines: object = Object.freeze({});
  private readonly containerFullAccess: boolean;
  /** Full access with an unconfined shell (a container, or confinement turned off): the file tools reach what the shell reaches. */
  private readonly filesFollowShell: boolean;
  private readonly getExtraReadDirs: () => readonly string[];
  private readonly getExtraWritableDirs: () => readonly string[];
  private readonly policyOptions: ChatSandboxPolicyOptions;
  private readonly chatSecretEnv = new Map<string, string>();

  constructor(options: ReadRootSandboxOptions) {
    const primaryRoot = path.resolve(options.primaryRoot);
    const policyOptions = {
      ...(options.policyOptions ?? {}),
      ...(options.containerFullAccess === true ? { containerFullAccess: true } : {})
    };
    super(chatSandboxPolicy(primaryRoot, { ...policyOptions, gitWork: true }));
    this.primaryRoot = primaryRoot;
    this.containerFullAccess = options.containerFullAccess === true;
    const confinement = resolveEffectiveChatShellConfinement(policyOptions);
    this.filesFollowShell = this.containerFullAccess ? confinement !== "required" : options.fullAccess === true && confinement === "off";
    this.getExtraReadDirs = options.getExtraReadDirs ?? (() => []);
    this.getExtraWritableDirs = options.getExtraWritableDirs ?? (() => []);
    this.policyOptions = policyOptions;
    const selectedNames = new Set(options.policyOptions?.secretEnv ?? Object.keys(options.chatSecretEnv ?? {}));
    for (const [name, value] of Object.entries(options.chatSecretEnv ?? {})) {
      if (!selectedNames.has(name)) continue;
      this.chatSecretEnv.set(name, value);
      registerHeldSecretValues([value]);
    }
  }

  /** Add one approved named secret to this session's shell environment. */
  setChatSecret(name: string, value: string): void {
    this.chatSecretEnv.set(name, value);
    registerHeldSecretValues([value]);
  }

  // Every way output leaves `run` is masked: the result and the streamed chunks (background shell jobs
  // keep those and hand them to the model through shell_output).
  override async run(command: Parameters<LocalSandbox["run"]>[0]): ReturnType<LocalSandbox["run"]> {
    const values = [...this.chatSecretEnv.values()];
    const stdout = command.onStdoutChunk === undefined ? undefined : createSecretChunkMasker(values, command.onStdoutChunk);
    const stderr = command.onStderrChunk === undefined ? undefined : createSecretChunkMasker(values, command.onStderrChunk);
    const other = Object.hasOwn(command, SPAWN_OBSERVER) ? (command as ObservedCommand)[SPAWN_OBSERVER] : undefined;
    let endWait = startToolWait("not started yet: looking at the protected files in this folder");
    const changed = withChangedRun(this, command), started = await passingOverOwnStores(changed, this.primaryRoot);
    const observed: ObservedCommand = {
      ...started,
      env: this.withChatSecrets(command.env),
      ...(stdout !== undefined ? { onStdoutChunk: stdout.push } : {}),
      ...(stderr !== undefined ? { onStderrChunk: stderr.push } : {}),
      [SPAWN_OBSERVER]: (spawn) => {
        endWait();
        if (spawn.exited === true) endWait = startToolWait("ended: checking that the protected files in this folder are unchanged");
        other?.(spawn);
      }
    };
    const result = await withYesToLine(this, command, () => keepingResult(() => withOpenedFiles(this, command, observed, (opened) => super.run(opened)))).catch(throwWithWayToRead).finally(() => endWait());
    // Only what Omega itself put into the line keeps files out of a search. Beside the errors, so that the model and the step say the same.
    const says = changed === command || result.exitCode === 127 ? undefined : saysLeftOut(this.primaryRoot, lineOf(command), command.cwd);
    if (says !== undefined) stderr?.push(`${says}\n`);
    await Promise.all([stdout?.flush(), stderr?.flush()]);
    return { ...result, stdout: maskSecretValues(result.stdout, values), stderr: maskSecretValues(says === undefined ? result.stderr : `${result.stderr}${result.stderr === "" || result.stderr.endsWith("\n") ? "" : "\n"}${says}\n`, values) };
  }

  private withChatSecrets(env: Readonly<Record<string, string>> | undefined): Record<string, string> {
    return { ...Object.fromEntries(this.chatSecretEnv), ...env };
  }

  override environmentOf(command: Parameters<LocalSandbox["environmentOf"]>[0]): ReturnType<LocalSandbox["environmentOf"]> {
    return super.environmentOf({ env: this.withChatSecrets(command.env) });
  }

  override async inspectCommand(command: Parameters<LocalSandbox["inspectCommand"]>[0]): ReturnType<LocalSandbox["inspectCommand"]> {
    const inspection = await super.inspectCommand(command);
    return inspection.refusal === undefined ? inspection : { ...inspection, refusal: withWayToRead(inspection.refusal) };
  }

  /** The chat can ask a person about a line that was not checked to its end; it starts only with the yes to it. */
  protected override mayStartUncheckedLine(starting: boolean): boolean {
    return !starting || hasYesToLine();
  }

  /**
   * This subclass widens READS to the operator-added dirs, so the published confinement report must
   * widen with it — otherwise `/sandbox` would understate what the file tools actually reach.
   */
  protected override fileToolReadRoots(): readonly string[] {
    return [this.primaryRoot, ...this.extraReadRoots()];
  }

  /** The published write roots: the workspace, the operator's grants, and the whole filesystem where the file tools follow the shell. */
  fileToolWriteRoots(): readonly string[] {
    return [this.primaryRoot, ...this.extraWritableRoots(), ...(this.filesFollowShell && this.primaryRoot !== FILESYSTEM_ROOT ? [FILESYSTEM_ROOT] : [])];
  }

  /** The dynamic writable roots are explicit session grants, not the read-only `/add-dir` roots. */
  protected extraWritableRoots(): readonly string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    for (const entry of this.getExtraWritableDirs()) {
      if (entry.trim().length === 0) continue;
      const root = path.resolve(this.primaryRoot, entry);
      if (root === this.primaryRoot || seen.has(root)) continue;
      seen.add(root);
      roots.push(root);
    }
    return roots;
  }

  override async writeFile(filePath: string, content: string): Promise<void> {
    const root = this.writableRootFor(filePath);
    return root === undefined
      ? super.writeFile(filePath, content)
      : this.withExtraWritableRoot(root, this.absolutePath(filePath), (sandbox, routedPath) => sandbox.writeFile(routedPath, content));
  }

  override async writeFileBytes(filePath: string, content: Uint8Array): Promise<void> {
    const root = this.writableRootFor(filePath);
    return root === undefined
      ? super.writeFileBytes(filePath, content)
      : this.withExtraWritableRoot(root, this.absolutePath(filePath), (sandbox, routedPath) => sandbox.writeFileBytes(routedPath, content));
  }

  override async deleteFile(filePath: string): Promise<void> {
    const root = this.writableRootFor(filePath);
    return root === undefined
      ? super.deleteFile(filePath)
      : this.withExtraWritableRoot(root, this.absolutePath(filePath), (sandbox, routedPath) => sandbox.deleteFile(routedPath));
  }

  override async moveFile(from: string, to: string, options = {}): Promise<void> {
    const root = this.commonWritableRoot(from, to);
    return root === undefined
      ? super.moveFile(from, to, options)
      : this.withExtraWritableRoot(root, this.absolutePath(from), (sandbox, fromPath) => sandbox.moveFile(fromPath, this.absolutePath(to), options));
  }

  override async copyFile(from: string, to: string, options = {}): Promise<void> {
    const root = this.commonWritableRoot(from, to);
    return root === undefined
      ? super.copyFile(from, to, options)
      : this.withExtraWritableRoot(root, this.absolutePath(from), (sandbox, fromPath) => sandbox.copyFile(fromPath, this.absolutePath(to), options));
  }

  override async deleteDirectory(dirPath: string, options = {}): Promise<void> {
    const root = this.writableRootFor(dirPath);
    return root === undefined
      ? super.deleteDirectory(dirPath, options)
      : this.withExtraWritableRoot(root, this.absolutePath(dirPath), (sandbox, routedPath) => sandbox.deleteDirectory(routedPath, options));
  }

  /**
   * The rules for a root beside the workspace. One that holds the workspace (the whole filesystem, a scratch folder with
   * the workspace in it) also keeps the workspace's protected paths closed. The Omega home of this session stays closed
   * too, also when the workspace lies inside it or the operator added that home itself or a folder around it; only a
   * folder the operator added inside that home is open.
   */
  private policyForRoot(root: string, options: ChatSandboxPolicyOptions = this.policyOptions): ReturnType<typeof chatSandboxPolicy> {
    const policy = chatSandboxPolicy(root, options);
    const realRoot = realPath(root);
    const holdsWorkspace = isPathInsideRoot(realRoot, realPath(this.primaryRoot));
    const openedInside = (vault: string): boolean => !this.isAutomaticRoot(root) && realRoot !== realPath(vault) && isPathInsideRoot(realPath(vault), realRoot);
    return {
      ...policy,
      antiLeak: { ...policy.antiLeak, forbiddenPaths: [
        ...(policy.antiLeak?.forbiddenPaths ?? []),
        ...[this.policyOptions.env, process.env].flatMap((env) => chatOmegaVaultPaths(undefined, env)).filter((vault) => !openedInside(vault)),
        ...(holdsWorkspace ? (this.containerFullAccess ? [".omega"] : CHAT_FORBIDDEN_PATHS).map((entry) => path.join(this.primaryRoot, entry)) : [])
      ] }
    };
  }

  /** A root nobody asked for: the scratch folders of a container and the whole filesystem. */
  private isAutomaticRoot(root: string): boolean {
    return !this.operatorRoots().includes(root);
  }

  private operatorRoots(): readonly string[] {
    return [...this.getExtraReadDirs(), ...this.getExtraWritableDirs()]
      .filter((entry) => entry.trim().length > 0)
      .map((entry) => path.resolve(this.primaryRoot, entry));
  }

  private absolutePath(requestedPath: string): string {
    return path.isAbsolute(requestedPath) ? path.resolve(requestedPath) : path.resolve(this.primaryRoot, requestedPath);
  }

  private writableRootFor(requestedPath: string): string | undefined {
    const resolved = this.absolutePath(requestedPath);
    const own = isPathInsideRoot(this.primaryRoot, resolved);
    // A file of the workspace keeps the workspace's rules when the operator added a folder around the workspace.
    return this.extraWritableRoots().find((root) => isPathInsideRoot(root, resolved) && !(own && isPathInsideRoot(root, this.primaryRoot))) ?? (this.filesFollowShell && !own ? FILESYSTEM_ROOT : undefined);
  }

  private commonWritableRoot(from: string, to: string): string | undefined {
    const fromRoot = this.writableRootFor(from);
    const toRoot = this.writableRootFor(to);
    return fromRoot !== undefined && fromRoot === toRoot ? fromRoot : undefined;
  }

  private async withExtraWritableRoot<T>(
    root: string,
    requestedPath: string,
    operation: (sandbox: LocalSandbox, routedPath: string) => Promise<T>
  ): Promise<T> {
    if (!isPathInsideRoot(root, requestedPath)) {
      throw new Error(`Sandbox writable root escape: ${requestedPath}`);
    }
    const sandbox = new LocalSandbox(this.policyForRoot(root));
    try {
      return await operation(sandbox, path.relative(root, requestedPath));
    } finally {
      await sandbox.dispose();
    }
  }

  override async readFile(filePath: string): Promise<string> {
    let primaryError: unknown;
    try {
      return await super.readFile(filePath);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(filePath, primaryError, (sandbox, routedPath) => sandbox.readFile(routedPath));
  }

  // The file-ops floor (dca0ef79) made file_read/file_list PREFER readFileBytes/listEntries when the
  // sandbox offers them; LocalSandbox does, so without these overrides the preferred methods bypass
  // the extra-read-root fallback entirely and `/sandbox-add-read-dir` silently stops working.
  override async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    let primaryError: unknown;
    try {
      return await super.readFileBytes(filePath, maxBytes);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(
      filePath,
      primaryError,
      (sandbox, routedPath) => sandbox.readFileBytes(routedPath, maxBytes)
    );
  }

  override async listFiles(dirPath: string): Promise<string[]> {
    let primaryError: unknown;
    try {
      return await super.listFiles(dirPath);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(dirPath, primaryError, (sandbox, routedPath) => sandbox.listFiles(routedPath));
  }

  override async listEntries(
    dirPath: string,
    options?: SandboxListEntriesOptions
  ): Promise<readonly SandboxDirectoryEntry[]> {
    let primaryError: unknown;
    try {
      return await super.listEntries(dirPath, options);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(
      dirPath,
      primaryError,
      (sandbox, routedPath) => sandbox.listEntries(routedPath, options)
    );
  }

  override async listEntriesBounded(
    dirPath: string,
    options: SandboxBoundedListEntriesOptions
  ): Promise<SandboxBoundedDirectoryListing> {
    let primaryError: unknown;
    try {
      return await super.listEntriesBounded(dirPath, options);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(
      dirPath,
      primaryError,
      (sandbox, routedPath) => sandbox.listEntriesBounded(routedPath, options)
    );
  }

  /**
   * The primary root's rule, with the reads the operator allowed inside the workspace: a protected folder added as a read
   * dir is searched as `file_read` reads it, under that dir's own rules. A search never leaves the primary root.
   */
  override async searchProtection(searchPath: string): Promise<SandboxSearchProtection | undefined> {
    return this.protectionOfSearch(searchPath).catch(throwWithWayToRead);
  }

  override async realPath(filePath: string): Promise<string> {
    return super.realPath(filePath).catch(throwWithWayToRead);
  }

  private async protectionOfSearch(searchPath: string): Promise<SandboxSearchProtection | undefined> {
    const allowed = await this.allowedInsideWorkspace();
    if (allowed.length === 0) return super.searchProtection(searchPath);
    const allowedPath = async (filePath: string): Promise<boolean> => {
      const resolved = path.resolve(this.primaryRoot, filePath);
      for (const { root, protection } of allowed) {
        if (isPathInsideRoot(root, resolved) && await protection?.protectedPathOf(resolved) === undefined) return true;
      }
      return false;
    };
    const resolvedSearch = path.resolve(this.primaryRoot, searchPath);
    let primary: SandboxSearchProtection | undefined;
    try {
      primary = await super.searchProtection(searchPath);
    } catch (error) {
      const within = allowed.find(({ root }) => isPathInsideRoot(root, resolvedSearch));
      if (within === undefined) throw error;
      // Refused by the primary rules only: the added dir answers for everything below the search path.
      const own = await within.sandbox.searchProtection(resolvedSearch).catch(() => { throw error; });
      return {
        ...(own?.excludedNames !== undefined ? { excludedNames: own.excludedNames } : {}),
        excluded: (own?.excluded ?? []).map((entry) => ({ ...entry, fromRoot: `${path.relative(this.primaryRoot, resolvedSearch)}/${entry.fromSearch}` })),
        protectedPathOf: async (filePath) => own?.protectedPathOf(path.resolve(this.primaryRoot, filePath)),
        readAllowed: true
      };
    }
    if (primary === undefined) return undefined;
    const rule = primary.protectedPathOf;
    const onTheWay = new Set(allowed.flatMap(({ root }) => path.relative(this.primaryRoot, root).toLowerCase().split(path.sep)));
    return {
      ...(this.containerFullAccess ? {} : { [LEFT_OUT_OF_SEARCHES]: searchesLeaveOut(this.primaryRoot, allowed.map(({ root }) => root))(path.relative(this.primaryRoot, resolvedSearch)) }), // An entry that holds an allowed dir is walked; the check of each result decides what is shown from it.
      ...(primary.excludedNames !== undefined ? { excludedNames: primary.excludedNames.filter((name) => !onTheWay.has(name.toLowerCase())) } : {}),
      ...(primary.readAllowed === true ? { readAllowed: true } : {}),
      excluded: primary.excluded.filter((entry) => !allowed.some(({ root }) => isPathInsideRoot(path.join(this.primaryRoot, entry.fromRoot), root))),
      protectedPathOf: async (filePath) => {
        const refused = await rule(filePath);
        return refused === undefined || await allowedPath(filePath) ? undefined : refused;
      }
    };
  }

  /** The operator's read dirs inside the primary root, each with the rules `file_read` applies in it. */
  private async allowedInsideWorkspace(): Promise<readonly { readonly root: string; readonly sandbox: LocalSandbox; readonly protection: SandboxSearchProtection | undefined }[]> {
    const roots = this.extraReadRoots().filter((root) => !this.isAutomaticRoot(root) && isPathInsideRoot(this.primaryRoot, root));
    const allowed = await Promise.all(roots.map(async (root) => {
      const sandbox = new LocalSandbox(this.policyForRoot(root, this.containerFullAccess ? { containerFullAccess: true } : {}));
      try {
        return [{ root, sandbox, protection: await sandbox.searchProtection(root) }];
      } catch {
        return []; // Gone, or a home credential store: file_read refuses it too.
      }
    }));
    return allowed.flat();
  }

  private async withExtraReadRoot<T>(
    requestedPath: string,
    primaryError: unknown,
    operation: (sandbox: LocalSandbox, routedPath: string) => Promise<T>
  ): Promise<T> {
    let lastExtraError: unknown;
    for (const root of this.extraReadRoots()) {
      const routedPath = routePathInsideRoot(this.primaryRoot, root, requestedPath);
      // What the workspace's own rules refused is not read through a root nobody asked for instead.
      if (routedPath === undefined || (this.isAutomaticRoot(root) && isPathInsideRoot(this.primaryRoot, routedPath))) {
        continue;
      }
      try {
        return await operation(
          new LocalSandbox(root === FILESYSTEM_ROOT ? this.policyForRoot(root) : this.policyForRoot(root, this.containerFullAccess ? { containerFullAccess: true } : {})),
          routedPath
        );
      } catch (error) {
        lastExtraError = error;
      }
    }
    return throwWithWayToRead(lastExtraError ?? primaryError);
  }

  protected extraReadRoots(): readonly string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    const candidates: string[] = [...this.getExtraReadDirs(), ...this.getExtraWritableDirs()];
    if (this.containerFullAccess) {
      candidates.push(os.tmpdir(), "/tmp");
    }
    if (this.filesFollowShell) candidates.push(FILESYSTEM_ROOT);
    for (const entry of candidates) {
      if (entry.trim().length === 0) {
        continue;
      }
      const root = path.resolve(this.primaryRoot, entry);
      if (root === this.primaryRoot || seen.has(root)) {
        continue;
      }
      seen.add(root);
      roots.push(root);
    }
    return roots;
  }
}

/** The line that `command` runs: what a shell gets, or a program with its words as the gate writes them. */
export function lineOf({ command, args = [] }: Pick<SandboxRunCommand, "command" | "args">): string {
  const isShell = /(?:^|[\\/])(?:ba|z|da|k)?sh(?:\.exe)?$/iu.test(command) && /^-\w*c$/u.test(args.at(-2) ?? "");
  return isShell ? args.at(-1)! : commandApprovalPrefix([command, ...args]);
}

/** The refusal of an `.ssh` folder below the root, with the way to read it. A person has to type it, so nothing is opened by saying so. */
function withWayToRead(refusal: string): string {
  const folder = /^Sandbox anti-leak policy forbids (?:command referencing|(?:read|list|stat) of) protected path: (.+?[\\/]\.ssh)(?=$| \(|\. )/u.exec(refusal)?.[1];
  return folder === undefined ? refusal : `${refusal.replace(/\.$/u, "")}. To let the file tools read it, add the folder: \`/sandbox-add-read-dir ${folder}\`.`;
}

function throwWithWayToRead(error: unknown): never {
  const said = error instanceof Error ? withWayToRead(error.message) : undefined;
  // Written only where it changes: the error of a signal is a DOMException, and its message cannot be written.
  if (error instanceof Error && said !== undefined && said !== error.message) error.message = said;
  throw withWordsForModel(error);
}

function maskSecretValues(text: string, values: readonly string[]): string {
  return values
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length)
    .reduce((output, value) => output.split(value).join("[redacted]"), text);
}

/**
 * Mask `values` in a stream of chunks before `forward` sees them. A value can arrive split across two
 * chunks, so an end that can be the begin of a value is held until the next chunk or `flush`, and a
 * value that straddles the cut is held whole. Any other end goes out at once: a prompt waits for its
 * answer, so nothing would come behind it.
 */
export function createSecretChunkMasker(
  values: readonly string[],
  forward: (chunk: string) => void | Promise<void>
): { readonly push: (chunk: string) => void | Promise<void>; readonly flush: () => void | Promise<void> } {
  const secrets = values.filter((value) => value.length > 0);
  /** How many characters at the end of `text` are the begin of a value. */
  const begun = (text: string): number => Math.max(0, ...secrets.map((value) => {
    let length = Math.min(value.length - 1, text.length);
    while (length > 0 && !text.endsWith(value.slice(0, length))) length -= 1;
    return length;
  }));
  let pending = "";
  const emit = (text: string): void | Promise<void> => (text.length === 0 ? undefined : forward(maskSecretValues(text, secrets)));
  return {
    push: (chunk) => {
      if (secrets.length === 0) return forward(chunk);
      const buffer = pending + chunk;
      let cut = buffer.length - begun(buffer);
      for (let moved = true; moved && cut > 0;) {
        moved = false;
        for (const value of secrets) {
          for (let at = buffer.indexOf(value, Math.max(0, cut - value.length + 1)); at !== -1 && at < cut; at = buffer.indexOf(value, at + 1)) {
            if (at + value.length > cut) {
              cut = at;
              moved = true;
            }
          }
        }
      }
      pending = buffer.slice(cut);
      return emit(buffer.slice(0, cut));
    },
    flush: () => {
      const rest = pending;
      pending = "";
      return emit(rest);
    }
  };
}

export function createReadRootSandbox(options: ReadRootSandboxOptions): ReadRootSandbox {
  return new ReadRootSandbox(options);
}

function routePathInsideRoot(primaryRoot: string, root: string, requestedPath: string): string | undefined {
  const resolved = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(primaryRoot, requestedPath);
  return isPathInsideRoot(root, resolved) ? resolved : undefined;
}

/** The path without links, or as it is when it is not there. */
function realPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function isPathInsideRoot(root: string, resolved: string): boolean {
  return resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}
