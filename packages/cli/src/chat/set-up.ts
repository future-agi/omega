/**
 * Whether Omega is set up. This is the one test of it: a chat that starts with a model to talk to asks nothing first, and one that has
 * none opens the ways to connect one. It only reads what is saved or set on this computer, and nothing is sent.
 *
 * What counts: the saved model, with the key or the sign-in that it needs; any other saved key or sign-in; a service the person added; a
 * key in the environment, once the person said yes to it (env-key-question.ts asks one time). A model server that runs here but was never
 * chosen does not count, because Omega never chooses one for a person. Whether setup was once finished in this folder says nothing.
 */
import type { ConnectAuthMode, ConnectVendor } from "../connect/store.js";
import { backendCredentialPresent } from "./backend-credential-present.js";
import { CLAUDE_CODE_BACKEND } from "./claude-code-backend.js";
import { firstEnvKeyVendor } from "./backend-resolution.js";
import { detectProviders } from "./onboarding-wizard.js";
import {
  addedEndpointChoice,
  agreedEnvKey,
  chatRouteNamed,
  storedChatVendors,
  withoutRefusedEnvKeys,
} from "./unnamed-model.js";
import { firstUnlistedService } from "./unlisted-service.js";
import { valueAfter } from "./utils.js";

export interface SetUpQuestion {
  /** The arguments of the chat, as typed. */
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** The model of the saved settings. */
  readonly saved?: { readonly backend?: string; readonly model?: string } | undefined;
  /** Saved keys and sign-ins, when they are read already. */
  readonly stored?: ReadonlyMap<ConnectVendor, ConnectAuthMode> | undefined;
}

/** The names of the offline show, which is no model. */
const NO_MODEL: ReadonlySet<string> = new Set(["", "echo", "local", "offline"]);

export async function isSetUp({ args, env, saved, stored }: SetUpQuestion): Promise<boolean> {
  // Who names a provider goes there, and the chat says what is missing.
  if ((valueAfter(args, "--backend") ?? "").trim() !== "") return true;
  // A key that the person said no to is as good as none.
  const allowed = withoutRefusedEnvKeys(env);
  const backend = saved?.backend?.trim().toLowerCase() ?? "";
  // The local Claude Code brings its own sign-in, which only it can check.
  if (backend === CLAUDE_CODE_BACKEND) return true;
  if (!NO_MODEL.has(backend) && (await backendCredentialPresent(backend, allowed))) return true;
  if ((stored ?? (await storedChatVendors(allowed))).size > 0) return true;
  if (agreedEnvKey(allowed) !== undefined || chatRouteNamed([], allowed)) return true;
  if ((await addedEndpointChoice([], allowed)) !== undefined) return true;
  // An address that lacks only its model: the chat asks it, and then the person.
  if (firstEnvKeyVendor(allowed) === undefined && firstUnlistedService(allowed) !== undefined) return true;
  // A model that is named without its company runs with the key that is there.
  const model = valueAfter(args, "--model") ?? saved?.model;
  return model !== undefined && detectProviders(allowed).some(({ configured }) => configured);
}
