/**
 * What `/cd` hands to the chat it starts that no start flag says (cd-settings.ts chooses it): the permission mode, and the
 * money the hard spend cap has counted. It is one environment variable, taken out when it is read, so nothing the chat runs
 * inherits it. It is not in a file, which a tool of the agent could change, and it never says full access.
 */
import { regExpExec } from "../own-fields.js";

const CARRIED_ENV = "OMEGA_CHAT_CARRIED";
const CARRIED_VALUE = /^(default|auto-edit|plan)?(?::(\d{1,12}(?:\.\d{1,20})?))?$/u;

export interface CarriedSettings {
  /** Absent when the start flags and settings already say it. */
  readonly mode?: "default" | "auto-edit" | "plan";
  /** US dollars the hard spend cap had counted; absent without a cap. */
  readonly spentUsd?: number;
}

function read(value: string | undefined): CarriedSettings {
  const [, mode, spent] = (value === undefined ? null : regExpExec(CARRIED_VALUE, value)) ?? [];
  return {
    ...(mode !== undefined ? { mode: mode as "default" | "auto-edit" | "plan" } : {}),
    ...(spent !== undefined ? { spentUsd: Number(spent) } : {}),
  };
}

let carried = read(process.env[CARRIED_ENV]);
delete process.env[CARRIED_ENV];

/** What this chat took over from the one that started it with `/cd`; empty for every other start. */
export const carriedSettings = (): CarriedSettings => carried;

/** For tests: this process as the one that `env` starts. */
export function startedWithCarriedSettings(env: NodeJS.ProcessEnv): void {
  carried = read(env[CARRIED_ENV]);
}

/** The environment for the next chat. The money is rounded up, so many moves never gain a call. */
export function withCarriedSettings(
  env: NodeJS.ProcessEnv,
  settings: CarriedSettings | undefined,
): NodeJS.ProcessEnv {
  if (settings?.mode === undefined && settings?.spentUsd === undefined) return env;
  const { mode, spentUsd } = settings;
  const spent = spentUsd === undefined ? "" : `:${(Math.ceil(spentUsd * 1e9) / 1e9).toFixed(9)}`;
  return { ...env, [CARRIED_ENV]: `${mode ?? ""}${spent}` };
}
