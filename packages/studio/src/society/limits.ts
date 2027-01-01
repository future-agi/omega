// The limits a person set on the card before a society starts (studio-ui society/SocietyLaunchCard.tsx): one concern. They
// come in the run's metadata and hold for every society of the run: how many agents it may have and at how many tokens it
// stops. A run without them, as from the API, is as before.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Charter, RunSocietyTreeOptions } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";

export const STUDIO_SOCIETY_LIMITS_METADATA_KEY = "studioSocietyLimits";

export interface StudioSocietyLimits {
  readonly maxAgents: number;
  readonly tokens: number;
}

const limitsOfRun = new AsyncLocalStorage<StudioSocietyLimits | undefined>();

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** The limits in a run's metadata, undefined for none. Anything but two whole numbers from 1 is refused (400 invalid_run). */
export function studioSocietyLimitsOf(metadata: unknown): StudioSocietyLimits | undefined {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    !Object.hasOwn(metadata, STUDIO_SOCIETY_LIMITS_METADATA_KEY)
  )
    return undefined;
  const value: unknown = (metadata as Record<string, unknown>)[STUDIO_SOCIETY_LIMITS_METADATA_KEY];
  if (
    typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, "maxAgents") &&
    Object.hasOwn(value, "tokens")
  ) {
    const { maxAgents, tokens } = value as Record<string, unknown>;
    if (isCount(maxAgents) && isCount(tokens)) return { maxAgents, tokens };
  }
  throw new StudioProtocolError(
    "invalid_run",
    `metadata.${STUDIO_SOCIETY_LIMITS_METADATA_KEY} needs maxAgents and tokens, each a whole number from 1`,
    400,
    { field: `metadata.${STUDIO_SOCIETY_LIMITS_METADATA_KEY}` },
  );
}

/** Runs `execute` with the limits of the run's metadata. */
export function withStudioSocietyLimits<T>(metadata: unknown, execute: () => T): T {
  return limitsOfRun.run(studioSocietyLimitsOf(metadata), execute);
}

/**
 * The charter with the run's limit of tokens. More candidates than the run allows are refused before any of them works. Core
 * cannot count the calls of an entry's own `workerExecutor` and refuses a limit of tokens beside one, so there only the
 * number of agents holds; the card says so.
 */
export function limitedCharter(
  charter: Charter,
  agents: number,
  options: RunSocietyTreeOptions,
): Charter {
  const limits = limitsOfRun.getStore();
  if (limits === undefined) return charter;
  if (agents > limits.maxAgents) {
    throw new Error(
      `This society has ${agents} agents and the run allows ${limits.maxAgents}. Start it again and allow more.`,
    );
  }
  if (options.runtimeOptions?.workerExecutor !== undefined) return charter;
  return {
    ...charter,
    budget: {
      ...charter.budget,
      tokens: Math.min(charter.budget.tokens ?? limits.tokens, limits.tokens),
    },
  };
}
