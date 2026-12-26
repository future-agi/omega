/**
 * `omega chat --worktree <name>` starts the chat in a git worktree of this repository.
 *
 * The worktree lives at `<repo>/.omega/worktrees/<name>`, or under the chat config's `worktree.root`. Users may choose the starting ref with
 * `--from` and the branch independently with `--branch`; the first launch makes it from that ref and
 * later launches with the same name reopen it, also while another chat uses it. Unlike background
 * checkouts, these belong to the user: Omega never removes them. `git worktree remove .omega/worktrees/<name>` does, when the user is done.
 */
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { withFileLock } from "../connect/core-file-lock.js";
import { execGit, gitLookEnds } from "./git-exec.js"; import { gitInFolder } from "../own-programs.js";
import { ensureOmegaDirGitignore, OMEGA_DIR_NAME } from "./omega-dir-gitignore.js";
import { formatWorktreeSetupFailure, setupCreatedWorktree } from "./worktree-setup.js";

const GIT_METADATA_TIMEOUT_MS = 15_000;
const GIT_FETCH_TIMEOUT_MS = 120_000;
const GIT_WORKTREE_ADD_TIMEOUT_MS = 120_000;
/** How long a launch waits for another one that is making the same worktree right now. */
const WORKTREE_MAKER_WAIT_MS = 60_000;
/** Longer than a worktree can take to make: its checkout, and a setup command of at most ten minutes. */
const WORKTREE_LOCK_STALE_MS = 15 * 60_000;

export const CHAT_WORKTREE_FLAG = "--worktree";
export const CHAT_WORKTREE_FROM_FLAG = "--from";
export const CHAT_WORKTREE_BRANCH_FLAG = "--branch";
export const CHAT_WORKTREE_BRANCH_PREFIX = "omega/worktree/";

export type ChatWorktreeResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly path: string;
      readonly branch: string;
      /** The ref `--from` named, when it was given. */
      readonly baseRef?: string;
      readonly created: boolean;
      readonly repo: string;
    }
  | { readonly ok: false; readonly name: string; readonly reason: string };

export interface ChatWorktreeLocation {
  /** A path relative to the repository, or an absolute path on another drive. */
  readonly root?: string;
  /** Directories within which `root` may be created. */
  readonly allowedRoots?: readonly string[];
}

export interface ChatWorktreeArgs {
  readonly worktree: { readonly present: boolean; readonly value?: string };
  readonly from: { readonly present: boolean; readonly value?: string };
  readonly branch: { readonly present: boolean; readonly value?: string };
}

export type GitStartPoint =
  | { readonly ok: true; readonly commit: string; readonly display: string }
  | { readonly ok: false; readonly reason: string };

/** A worktree name is one path segment of letters, digits, dot, dash or underscore (no leading dot). */
export function validChatWorktreeName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name) && !name.includes("..") && !name.endsWith(".lock");
}

/** Parse the worktree options without accepting a missing value as a real ref or branch. */
export function chatWorktreeOptions(args: readonly string[]): ChatWorktreeArgs {
  return {
    worktree: optionArg(args, CHAT_WORKTREE_FLAG),
    from: optionArg(args, CHAT_WORKTREE_FROM_FLAG),
    branch: optionArg(args, CHAT_WORKTREE_BRANCH_FLAG)
  };
}

/** The `--worktree` value in argv (`--worktree name` or `--worktree=name`), when present. */
export function chatWorktreeArg(args: readonly string[]): { readonly present: boolean; readonly value?: string } {
  return chatWorktreeOptions(args).worktree;
}

/**
 * Resolve a local or remote git ref to an immutable commit. A missing remote-tracking branch is fetched
 * from its named remote, or from `origin` (the first configured remote) for an unqualified branch name.
 */
export async function resolveGitStartPoint(repo: string, requestedRef: string): Promise<GitStartPoint> {
  const ref = requestedRef.trim();
  // A ref is never a refspec: `:` names a destination and a leading `+` forces it, so either one could
  // overwrite a local branch through the fetch below.
  if (ref.length === 0 || ref.startsWith("-") || ref.startsWith("+") || ref.includes(":") || ref.includes("\0") || /\s/u.test(ref)) {
    return { ok: false, reason: `invalid base ref ${JSON.stringify(requestedRef)}` };
  }
  const direct = await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (direct !== undefined) return { ok: true, commit: direct, display: ref };

  const remote = await remoteForRef(repo, ref);
  if (remote === undefined) {
    return { ok: false, reason: `base ref ${JSON.stringify(ref)} was not found locally and no git remote is configured` };
  }
  // Fetch only a plain ref name (no ranges, globs or `@{}`), with no destination: it lands in FETCH_HEAD.
  if ((await git(repo, ["check-ref-format", "--allow-onelevel", remote.branch])) === undefined) {
    return { ok: false, reason: `invalid base ref ${JSON.stringify(requestedRef)}` };
  }
  try {
    await execGit(["-C", repo, "fetch", "--no-tags", "--no-recurse-submodules", remote.name, "--", remote.branch], {
      cwd: repo,
      timeoutMs: GIT_FETCH_TIMEOUT_MS
    });
  } catch (error) {
    return { ok: false, reason: `could not fetch base ref ${JSON.stringify(ref)}: ${errorText(error)}` };
  }
  const fetched =
    (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote.name}/${remote.branch}^{commit}`])) ??
    (await git(repo, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"]));
  return fetched === undefined
    ? { ok: false, reason: `base ref ${JSON.stringify(ref)} was not found after fetching ${remote.name}` }
    : { ok: true, commit: fetched, display: ref };
}

/** Make (or reopen) the named worktree of the repository that holds `workspaceRoot`. Never throws. */
export async function prepareChatWorktree(input: {
  readonly workspaceRoot: string;
  readonly name: string;
  /** Where worktrees go (`worktree` in the chat config); `<repo>/.omega/worktrees` by default. */
  readonly location?: ChatWorktreeLocation;
  readonly from?: string;
  readonly branch?: string;
  /** How long to wait for another launch that is making this worktree. */
  readonly makerWaitMs?: number;
}): Promise<ChatWorktreeResult> {
  const name = input.name.trim();
  if (!validChatWorktreeName(name)) {
    return { ok: false, name, reason: `"${input.name}" is not a worktree name: use letters, digits, dot, dash or underscore (up to 64), not starting with a dot` };
  }
  const checkout = await resolveCheckout(input.workspaceRoot);
  if (checkout === undefined) {
    return { ok: false, name, reason: `${input.workspaceRoot} is not inside a git repository, so there is nothing to make a worktree of` };
  }
  const branch = (input.branch ?? `${CHAT_WORKTREE_BRANCH_PREFIX}${name}`).trim();
  if (branch.length === 0 || branch.startsWith("-") || !(await validBranch(checkout.repo, branch))) {
    return { ok: false, name, reason: `"${input.branch ?? ""}" is not a valid git branch name` };
  }
  // A worktree of a worktree belongs to the main checkout: resolve to it so names stay in one place.
  const mainRepo = checkout.mainRepo, leftAlone = await whyGitWaits(mainRepo); if (leftAlone !== undefined) return { ok: false, name, reason: leftAlone };
  const defaultRoot = path.join(mainRepo, ".omega", "worktrees");
  const configuredRoot = input.location?.root === undefined
    ? defaultRoot
    : resolveConfiguredPath(input.location.root, mainRepo);
  const allowedRoots = input.location?.allowedRoots === undefined
    ? [defaultRoot]
    : input.location.allowedRoots.map((root) => resolveConfiguredPath(root, mainRepo));
  if (!isPathWithinAllowedRoot(configuredRoot, allowedRoots)) {
    return {
      ok: false,
      name,
      reason: `worktree root ${configuredRoot} is outside the allowed roots (${allowedRoots.join(", ") || "none"})`
    };
  }
  const worktreePath = path.join(configuredRoot, name);
  const lockPath = path.join(mainRepo, OMEGA_DIR_NAME, "worktree-locks", `${name}.lock`);
  const reopen = async (): Promise<ChatWorktreeResult | undefined> => {
    const registered = await registeredWorktrees(mainRepo);
    if (!registered.has(path.resolve(worktreePath)) || !existsSync(worktreePath)) return undefined;
    return {
      ok: true,
      name,
      path: worktreePath,
      branch: registered.get(path.resolve(worktreePath)) ?? branch,
      ...(input.from !== undefined ? { baseRef: input.from.trim() } : {}),
      created: false,
      repo: mainRepo
    };
  };
  // A finished worktree is reopened without writing anything, whoever else uses it and even where nothing can be written.
  if (!existsSync(lockPath)) {
    const reopened = await reopen();
    if (reopened !== undefined) return reopened;
  }
  // A repository can commit `.omega` as a link to anywhere: never make a checkout, or the lock held while one is
  // made, through one. In a real `.omega/`, write its self-ignoring `.gitignore` first so neither shows
  // in `git status`.
  const omegaDir = path.join(mainRepo, OMEGA_DIR_NAME);
  if (!isRealDirectoryOrAbsent(omegaDir)) {
    return { ok: false, name, reason: `${omegaDir} is not a plain folder (a link?), so no worktree is made through it` };
  }
  ensureOmegaDirGitignore(omegaDir);
  if (configuredRoot !== defaultRoot) {
    try {
      mkdirSync(configuredRoot, { recursive: true });
    } catch (error) {
      return { ok: false, name, reason: `could not create worktree root ${configuredRoot}: ${errorText(error)}` };
    }
  }

  const fail = (reason: string): ChatWorktreeResult => ({ ok: false, name, reason });
  const make = async (): Promise<ChatWorktreeResult> => {
    try {
      const reopened = await reopen();
      if (reopened !== undefined) return reopened;
      if (existsSync(worktreePath)) {
        return fail(`${worktreePath} exists but is not a git worktree; move it away or pick another name`);
      }
      const branchExists = (await git(mainRepo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) !== undefined;
      const base = input.from === undefined
        ? { ok: true as const, commit: "HEAD", display: "HEAD" }
        : await resolveGitStartPoint(mainRepo, input.from);
      if (!base.ok) return fail(base.reason);
      try {
        // Drop stale registrations (a worktree folder deleted by hand) so the add below is not refused.
        await git(mainRepo, ["worktree", "prune"]);
        const addArgs = branchExists
          ? ["-C", mainRepo, "worktree", "add", worktreePath, branch]
          : ["-C", mainRepo, "worktree", "add", "-b", branch, worktreePath, base.commit];
        await execGit(addArgs, { cwd: mainRepo, timeoutMs: GIT_WORKTREE_ADD_TIMEOUT_MS, projectHooks: true });
      } catch (error) {
        return fail(`git worktree add failed: ${errorText(error)}`);
      }
      const setup = await setupCreatedWorktree({
        sourceRoot: mainRepo,
        worktreeRoot: worktreePath,
        branch,
        created: true
      });
      if (!setup.ok) {
        // Only a branch this launch made is deleted; a user's existing `--branch` stays.
        await removeCreatedChatWorktree(mainRepo, worktreePath, branchExists ? undefined : branch);
        return fail(formatWorktreeSetupFailure(setup));
      }
      return { ok: true, name, path: worktreePath, branch, ...(input.from !== undefined ? { baseRef: base.display } : {}), created: true, repo: mainRepo };
    } catch (error) {
      return fail(`could not prepare worktree: ${errorText(error)}`);
    }
  };
  // Two launches never make one worktree at once: the second waits, then reopens what the first made. A setup that
  // fails removes the worktree again, so nobody may work in it before that is known.
  let made: ChatWorktreeResult | undefined;
  try {
    requireDirectory(path.dirname(lockPath));
    await withFileLock(lockPath, async () => { made = await make(); }, {
      timeoutMs: input.makerWaitMs ?? WORKTREE_MAKER_WAIT_MS,
      staleMs: WORKTREE_LOCK_STALE_MS
    });
  } catch (error) {
    if (made === undefined && errorText(error).startsWith("Timed out")) {
      return fail(`another omega chat is still making ${worktreePath}; try again when it is ready (if no other chat is making it, remove ${lockPath})`);
    }
  }
  return made ?? await make(); // where no lock can be written, go on as if alone
}

/** The one line a chat prints when it starts in a worktree. */
export function formatChatWorktreeNotice(result: Extract<ChatWorktreeResult, { ok: true }>): string {
  return `${result.created ? "Made" : "Reopened"} worktree ${result.name} at ${result.path} (branch ${result.branch}${result.baseRef !== undefined ? `, base ${result.baseRef}` : ""}). Remove it when done: git worktree remove ${quotedToCopy(path.relative(result.repo, result.path) || result.path) ?? "FOLDER"}\n`;
}

/** argv without worktree-specific options and without `--workspace`, so a caller can set `--workspace` itself. */
export function withoutWorktreeAndWorkspaceArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  const removed = new Set([CHAT_WORKTREE_FLAG, "--workspace", CHAT_WORKTREE_FROM_FLAG, CHAT_WORKTREE_BRANCH_FLAG]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (removed.has(arg)) {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("--")) index += 1;
      continue;
    }
    if ([CHAT_WORKTREE_FLAG, "--workspace", CHAT_WORKTREE_FROM_FLAG, CHAT_WORKTREE_BRANCH_FLAG].some((flag) => arg.startsWith(`${flag}=`))) continue;
    out.push(arg);
  }
  return out;
}

async function remoteForRef(repo: string, ref: string): Promise<{ readonly name: string; readonly branch: string } | undefined> {
  const remoteRef = /^refs\/remotes\/([^/]+)\/(.+)$/u.exec(ref);
  if (remoteRef !== null) return { name: remoteRef[1]!, branch: remoteRef[2]! };
  const slash = ref.indexOf("/");
  if (slash > 0) {
    const named = ref.slice(0, slash);
    if (await git(repo, ["remote", "get-url", named]) !== undefined) {
      return { name: named, branch: ref.slice(slash + 1) };
    }
  }
  const remotes = await git(repo, ["remote"]);
  const first = remotes?.split("\n").find((item) => item.length > 0);
  return first === undefined ? undefined : { name: first, branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref };
}

async function validBranch(repo: string, branch: string): Promise<boolean> {
  return (await git(repo, ["check-ref-format", "--branch", branch])) !== undefined;
}

function requireDirectory(dir: string): void {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info !== undefined) {
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${dir} is not a plain folder`);
    return;
  }
  const parent = path.dirname(dir);
  if (parent !== dir) requireDirectory(parent);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
    const made = lstatSync(dir);
    if (!made.isDirectory() || made.isSymbolicLink()) throw new Error(`${dir} is not a plain folder`);
  }
}

async function resolveCheckout(workspaceRoot: string): Promise<{ readonly repo: string; readonly mainRepo: string } | undefined> {
  const repo = await git(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (repo === undefined) return undefined;
  const commonDir = await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const resolvedRepo = path.resolve(repo);
  return {
    repo: resolvedRepo,
    mainRepo: commonDir !== undefined && path.basename(commonDir) === ".git" ? path.resolve(path.dirname(commonDir)) : resolvedRepo
  };
}

async function registeredWorktrees(repo: string): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  const listing = await git(repo, ["worktree", "list", "--porcelain"]);
  if (listing === undefined) return out;
  let current: string | undefined;
  for (const line of listing.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = path.resolve(line.slice("worktree ".length));
      out.set(current, undefined);
    } else if (line.startsWith("branch ") && current !== undefined) {
      out.set(current, line.slice("branch ".length).replace(/^refs\/heads\//, ""));
    }
  }
  return out;
}

function optionArg(args: readonly string[], flag: string): { readonly present: boolean; readonly value?: string } {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === flag) {
      const value = args[index + 1];
      return value === undefined || value.startsWith("--") ? { present: true } : { present: true, value };
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      return value.length > 0 ? { present: true, value } : { present: true };
    }
  }
  return { present: false };
}

async function git(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await execGit(["-C", cwd, ...args], { cwd, timeoutMs: GIT_METADATA_TIMEOUT_MS })).trim();
  } catch {
    return undefined;
  }
}

function resolveConfiguredPath(value: string, repo: string): string {
  const trimmed = value.trim();
  const withHome = trimmed === "~" || trimmed.startsWith("~/")
    ? path.join(homedir(), trimmed.slice(2))
    : trimmed;
  const resolved = path.resolve(repo, withHome);
  const missing: string[] = [];
  let existing = resolved;
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return resolved;
    missing.push(path.basename(existing));
    existing = parent;
  }
  try {
    return path.join(realpathSync(existing), ...missing.reverse());
  } catch {
    return resolved;
  }
}

function isPathWithinAllowedRoot(candidate: string, allowedRoots: readonly string[]): boolean {
  return allowedRoots.some((allowedRoot) => {
    const relative = path.relative(allowedRoot, candidate);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

async function removeCreatedChatWorktree(repo: string, worktreePath: string, branch: string | undefined): Promise<void> {
  await execGit(["-C", repo, "worktree", "remove", "--force", worktreePath], { cwd: repo, timeoutMs: GIT_WORKTREE_ADD_TIMEOUT_MS }).catch(() => undefined);
  if (existsSync(worktreePath)) await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
  if (branch !== undefined) await execGit(["-C", repo, "branch", "-D", branch], { cwd: repo, timeoutMs: GIT_METADATA_TIMEOUT_MS }).catch(() => undefined);
  await execGit(["-C", repo, "worktree", "prune"], { cwd: repo, timeoutMs: GIT_METADATA_TIMEOUT_MS }).catch(() => undefined);
}

function isRealDirectoryOrAbsent(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
}

function errorText(error: unknown): string {
  return error instanceof GitProgramRefusal ? error.tell() : (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { GitProgramRefusal } from "./git-programs.js";
import { quotedToCopy } from "../copy-line.js";

/** Without git nobody can say whether a folder is a worktree, so the launch ends with the reason when git may not run here. */
async function whyGitWaits(repo: string): Promise<string | undefined> {
  await gitLookEnds(["status"], repo);
  const now = gitInFolder(repo);
  if (now === "open") return undefined;
  return now === "closed"
    ? "a worktree needs git, and Omega does not use git in this folder until you trust it: from here git can go to another computer. To trust it: omega permissions trust-directory trusted"
    : "a worktree needs git, and Omega is still looking whether git stays on this computer from here. Start again in a moment, or trust the folder with: omega permissions trust-directory trusted";
}
