/**
 * Which profile a chat runs in after `/cd`. A profile that a project names belongs to that project and stays behind with
 * it: in the new folder the profile that folder names counts, when it is trusted, and otherwise the person's own one. The
 * one set with `omega profiles use` is their own one, so a trusted folder's profile wins over it. OMEGA_PROFILE wins over
 * both and goes along.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  confirmProjectProviders,
  projectProviderEntries,
  projectProviderLine,
  type ProjectProviderEntry,
} from "../connect/project-provider-boundary.js";
import { OMEGA_PROFILE_ENV } from "../connect/store.js";
import { approvalRulesPath } from "./approval-rules.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { loadChatConfigWithDiagnostics, resolveChatProfileEnvironment } from "./config.js";
import {
  buildDirectoryTrustInventory,
  directoryTrustInventoryJson,
  type DirectoryTrustInventory,
} from "./directory-trust-inventory.js";
import { recordDirectoryTrustDecision, resolveGitRoot } from "./directory-trust.js";
import { resolveActiveProfileName } from "./profiles.js";
import type { ChatCommandIo } from "./types.js";

export interface CdProfile {
  /** The person's own environment: without the profile of the project this chat leaves. The restart gets it. */
  readonly own: NodeJS.ProcessEnv;
  /** The environment the chat runs in there. */
  readonly there: NodeJS.ProcessEnv;
  readonly name: string;
  /** The chat runs in another profile there than here. */
  readonly changed: boolean;
}

/** The environment without a profile that a project chose for this chat. */
export function ownProfileEnvironment(
  io: Pick<ChatCommandIo, "profile">,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (io.profile?.source !== "project") return env;
  const own = { ...env };
  delete own[OMEGA_PROFILE_ENV];
  return own;
}

/**
 * The profile of this chat in `target`, as a start there chooses it now: a folder's own one counts once it is trusted.
 * `asTrusted` gives the one that a yes to the trust question leads to, for that question to name.
 */
export function cdProfile(
  io: Pick<ChatCommandIo, "profile">,
  env: NodeJS.ProcessEnv,
  target: string,
  asTrusted = false,
): CdProfile {
  const own = ownProfileEnvironment(io, env);
  const there = resolveChatProfileEnvironment(target, own, asTrusted);
  return {
    own,
    there: there.env,
    name: there.profile.name,
    changed: there.profile.name !== (io.profile?.name ?? resolveActiveProfileName(env)),
  };
}

/** Whether the provider and model that `args` name start in `target` in the environment `there`. */
export async function startsThere(
  io: ChatCommandIo,
  args: readonly string[],
  target: string,
  there: NodeJS.ProcessEnv,
): Promise<boolean> {
  const { config } = loadChatConfigWithDiagnostics(target, there, { migrate: false });
  try {
    const { profile: _here, ...rest } = io;
    const found = await resolveChatBackend({ ...rest, env: there, workspace: target }, args, {
      config,
      chatTurns: true,
      onNotice: () => undefined,
    });
    return found.ok;
  } catch {
    return false;
  }
}

/** What the trust question of `/cd` is about: a yes covers this, and nothing that came later. */
export interface CdTrustQuestion {
  readonly target: string;
  readonly profile: CdProfile;
  /** The providers of the folder's models.json, as the profile there sees them. The question lists them. */
  readonly providers: readonly ProjectProviderEntry[];
  /** The same ones, as the person's own profile sees them. */
  readonly ownProviders: readonly ProjectProviderEntry[];
  /** What else the folder brings, in words: the hooks by name, the rest by number. Empty when there is nothing. */
  readonly brings: string;
  /** All of it, to compare; undefined when it is no question of its own in the profile there. */
  readonly content?: string;
}

/** Read what the question is about, before it is asked. `profile` is the one a yes leads to. */
export async function readCdTrustQuestion(
  target: string,
  profile: CdProfile,
): Promise<CdTrustQuestion> {
  const { own, there } = profile;
  const inventory = await buildDirectoryTrustInventory({ workspaceRoot: target, env: there });
  const providers = inventory.providers ?? [];
  return {
    target,
    profile,
    providers,
    ownProviders: projectProviderEntries(target, own),
    brings: inWords(inventory),
    ...(there !== own ? { content: contentOf(target, inventory) } : {}),
  };
}

function inWords({ groups, providers }: DirectoryTrustInventory): string {
  // The question lists the providers itself. Hooks run commands, so they come first and with their names.
  const listed = groups.filter(
    ({ kind, items }) => items.length > 0 && (kind !== "models" || providers === undefined),
  );
  const hooks = listed.filter(({ kind }) => kind === "hooks");
  const others = listed.filter(({ kind }) => kind !== "hooks");
  return [
    ...hooks.map(({ label, items }) => `${label} (${items.join(", ")})`),
    ...others.map(({ label, items }) => `${label} (${items.length})`),
  ].join(", ");
}

/**
 * Save the yes: in the person's own profile, where a start looks first, and in the profile that the folder names, so that
 * the chat there does not ask the same again. The second only when the folder still names that profile and brings the same
 * as when the question was asked; otherwise the chat there asks. `saved` is false when a provider's confirmation was not
 * saved, and `changed` says that the folder is not what the question was about any more.
 */
export async function saveCdTrust(
  { target, profile, providers, ownProviders, content }: CdTrustQuestion,
  io: Pick<ChatCommandIo, "profile">,
  env: NodeJS.ProcessEnv,
  sessionId: string,
): Promise<{ readonly saved: boolean; readonly changed: boolean }> {
  const gitRoot = resolveGitRoot(target);
  const save = (home: NodeJS.ProcessEnv, entries: readonly ProjectProviderEntry[]): boolean => {
    recordDirectoryTrustDecision({
      workspaceRoot: target,
      decision: "trusted",
      sessionId,
      ...(gitRoot !== undefined ? { gitRoot } : {}),
      env: home,
    });
    return confirmProjectProviders({ workspaceRoot: target, entries, save: true, env: home });
  };
  const shown = new Set(providers.map(asShown));
  const saved = save(
    profile.own,
    ownProviders.filter((entry) => shown.has(asShown(entry))),
  );
  if (content === undefined) return { saved, changed: false };
  const now = cdProfile(io, env, target);
  const inventory = await buildDirectoryTrustInventory({ workspaceRoot: target, env: now.there });
  if (now.name !== profile.name || contentOf(target, inventory) !== content)
    return { saved, changed: true };
  return { saved: save(now.there, providers) && saved, changed: false };
}

/** Everything of a provider that the question shows, and its digest. */
function asShown(entry: ProjectProviderEntry): string {
  return JSON.stringify([entry.digest, projectProviderLine(entry)]);
}

/** The settings of a folder that its trust puts in use. The question names what is in them, not every value. */
const TRUSTED_SETTINGS = ["chat.config.json", "config.json", "models.json", "hooks.json"] as const;

/**
 * What the trust question about `target` covers: the list a trust card shows, and the text of the settings in it. As on
 * that card, workspace agents and saved workflows are not listed before the folder is trusted.
 */
function contentOf(target: string, inventory: DirectoryTrustInventory): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(directoryTrustInventoryJson(inventory)));
  hash.update(JSON.stringify(inventory.providers ?? []));
  const files = TRUSTED_SETTINGS.map((name) => path.join(target, ".omega", name));
  for (const file of [...files, approvalRulesPath(target)])
    hash.update(`${JSON.stringify([file, textOf(file)])}\n`);
  return hash.digest("hex");
}

function textOf(file: string): string | null {
  try {
    return readFileSync(file, "base64");
  } catch {
    return null;
  }
}
