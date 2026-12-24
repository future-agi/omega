/**
 * Which profile a chat runs in after `/cd`. A profile that a project names belongs to that project and stays behind with
 * it: in the new folder the profile that folder names counts, when it is trusted, and otherwise the person's own one. A
 * profile the person chose, with OMEGA_PROFILE or `omega profiles use`, goes along.
 */
import { OMEGA_PROFILE_ENV } from "../connect/store.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { loadChatConfigWithDiagnostics, resolveChatProfileEnvironment } from "./config.js";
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

/** The profile of this chat in `target`, as a start there chooses it now: a folder's own one counts once it is trusted. */
export function cdProfile(
  io: Pick<ChatCommandIo, "profile">,
  env: NodeJS.ProcessEnv,
  target: string,
): CdProfile {
  const own = ownProfileEnvironment(io, env);
  const there = resolveChatProfileEnvironment(target, own);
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
