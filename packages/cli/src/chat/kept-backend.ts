/**
 * A chat's `--backend` is not always the person's own word: `/cd` and `/restart` start the chat again and name the provider
 * it is on, and a start without one gets the provider that was saved. A provider whose key variable the person said no to
 * is not chosen because of that.
 */
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { valueAfter } from "./utils.js";

const KEPT_BACKEND_ENV = "OMEGA_CHAT_KEPT_BACKEND";

// Taken once, so that nothing the chat runs inherits it. Whoever sets it can only take a provider out of the choice.
let kept = process.env[KEPT_BACKEND_ENV] === "1";
delete process.env[KEPT_BACKEND_ENV];
/** Whether the person named the model of this start; undefined until its arguments are known. */
let namedModel = kept ? false : undefined;

/** Tells the arguments of a start before the saved provider is filled in, and returns them unchanged. */
export function startedWithArgs(args: readonly string[]): readonly string[] {
  // The full screen starts its chat with the filled-in arguments, so a later call takes nothing back.
  kept ||= valueAfter(args, "--backend") === undefined;
  const model = valueAfter(args, "--model")?.trim().toLowerCase() ?? "";
  namedModel ??= model !== "" && model !== "auto";
  return args;
}

/** The provider `backend` of this chat's `--backend`, when the person named it. */
export const typedBackend = (backend: string | undefined): string | undefined =>
  kept ? undefined : backend;

/** Whether the person said by this start where the chat goes: with the `backend` of its `--backend`, or with `--model`. */
export const isChosenStart = (backend: string | undefined): boolean =>
  typedBackend(backend) !== undefined || namedModel === true;

/** The provider that automatic choice keeps to: the one of `--backend`, unless it is one of the `refused`. */
export const automaticPin = (
  backend: string | undefined,
  refused: ReadonlySet<string>,
): string | undefined =>
  backend !== undefined &&
  [backend, vendorForBackend(backend) ?? backend].some((id) => refused.has(id))
    ? undefined
    : backend;

/** For the request of the next chat, when its `args` name a provider that the person did not name in `launchArgs`. */
export function keptBackendOf(
  launchArgs: readonly string[],
  args: readonly string[],
): { readonly keptBackend?: true } {
  const next = valueAfter(args, "--backend");
  return next !== undefined && next !== typedBackend(valueAfter(launchArgs, "--backend"))
    ? { keptBackend: true }
    : {};
}

/** The environment for the next chat. */
export const withKeptBackend = (
  env: NodeJS.ProcessEnv,
  keeps: boolean | undefined,
): NodeJS.ProcessEnv => (keeps === true ? { ...env, [KEPT_BACKEND_ENV]: "1" } : env);
