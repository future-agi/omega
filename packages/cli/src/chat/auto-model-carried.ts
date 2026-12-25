/**
 * `/model auto` is not a launch argument, so a chat that picks the model of each turn tells it to the one that `/cd` or
 * `/restart` starts.
 */
const AUTO_MODEL_ENV = "OMEGA_CHAT_AUTO_MODEL";

/** `pinned`: the launch named the provider with `--backend`, and automatic choice keeps to it. */
export type CarriedAutoModel = "free" | "pinned";

// Taken once, so that nothing the chat runs inherits it.
const carried = process.env[AUTO_MODEL_ENV];
delete process.env[AUTO_MODEL_ENV];

/** Whether the chat that `/cd` or `/restart` left had automatic choice on. */
export const autoModelCarried = (): boolean => carried === "free" || carried === "pinned";

/** The provider automatic choice keeps to. A `--backend` that only `/cd` or `/restart` named is not the person's. */
export const autoModelPin = (backend: string | undefined): string | undefined =>
  carried === "free" ? undefined : backend;

/** The environment for the next chat. */
export function withAutoModelCarried(
  env: NodeJS.ProcessEnv,
  auto: CarriedAutoModel | undefined,
): NodeJS.ProcessEnv {
  return auto === undefined ? env : { ...env, [AUTO_MODEL_ENV]: auto };
}
