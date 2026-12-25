/**
 * The managed rules for the model a chat is using, asked again before each request: a rule can be written while the chat
 * runs. A provider is let in together with the check that decides on it. That check is made again only after a settings
 * file has changed, so a request costs one look at the state of the files and reads none of them. While a file cannot be
 * read, for a mistake in it or because it is being saved, the chat keeps the rules it read last, which may be none. Only a
 * provider that was never asked about is refused then, as a new start is.
 */
import type { ModelProvider } from "@omega/core";
import {
  type LoadedManagedSettings,
  loadManagedSettings,
  managedSettingsStamp,
} from "./managed-settings.js";
import type { RefusedModelAdvice } from "./refused-model-advice.js";

/** Why the rules, as they are now, refuse a provider, or undefined when they allow it. */
export type RulesCheck = () => string | undefined;

interface InUse {
  readonly check: RulesCheck;
  /** The state of the settings files when they were looked at last. */
  stamp?: string;
  /** Whether there were rules when the files could be read last; the answer below is from then. Unset before that. */
  hadRules?: boolean;
  refusal?: RefusedModelAdvice | undefined;
}

const CHOOSE = "Choose a permitted model with /model, or ask your administrator.";
const REPAIR = "Ask your administrator to repair the managed settings file.";
const KEPT = "The rules this chat read before stay in force until the file can be read.";
const NONE_KEPT =
  "There were no rules when this chat read it last, so it goes on without any until the file can be read.";

/** A request that was not sent, because the managed settings were changed and do not allow the model in use any more. */
export class RulesRefusedError extends Error {
  constructor(readonly advice: RefusedModelAdvice) {
    super(`${advice.what} ${advice.inChat}`);
    this.name = "RulesRefusedError";
  }
}

/** The {@link RulesRefusedError} in `error` or in one of its causes. */
export function rulesRefusedErrorIn(error: unknown): RulesRefusedError | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof RulesRefusedError) return current;
    current = current.cause;
  }
  return undefined;
}

export class RulesInUse {
  private readonly providers = new WeakMap<ModelProvider, InUse>();
  /** The state of the files for which `say` was told that they cannot be read. */
  private told: string | undefined;

  /** `say` gets one line when the settings cannot be read any more and the rules read before stay in force. */
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly say: (line: string) => void = () => {},
  ) {}

  /** `provider` is in use from now on; `check` is the one that let it in. */
  admit(provider: ModelProvider, check: RulesCheck): void {
    this.providers.set(provider, { check });
    this.advice(provider); // under the rules as they are now: a chat that sends its first message later has read them
  }

  /** What the person is told when the rules do not allow `provider` any more; undefined while they do. */
  refusal(provider: ModelProvider | undefined): string | undefined {
    const refusal = this.advice(provider);
    return refusal === undefined ? undefined : `${refusal.what} ${refusal.inChat}`;
  }

  private advice(provider: ModelProvider | undefined): RefusedModelAdvice | undefined {
    const inUse = provider === undefined ? undefined : this.providers.get(provider);
    if (inUse === undefined) return undefined;
    // Taken before the files are read: a change made in between is seen at the next request.
    const stamp = managedSettingsStamp(this.env);
    if (stamp === inUse.stamp) return inUse.refusal;
    inUse.stamp = stamp;
    let managed = loadManagedSettings(this.env);
    const reason = managed.failClosed ? undefined : inUse.check();
    // The check reads the files itself, and they may have been saved in between.
    if (reason !== undefined) managed = loadManagedSettings(this.env);
    if (!managed.failClosed) {
      inUse.hadRules = managed.active;
      inUse.refusal = reason === undefined ? undefined : refused(reason);
    } else if (inUse.hadRules !== undefined) {
      if (this.told !== stamp) this.say(`${problem(managed)} ${inUse.hadRules ? KEPT : NONE_KEPT}`);
      this.told = stamp;
    } else {
      inUse.refusal = {
        what: `Every model is blocked because managed settings failed closed. ${problem(managed)} Nothing was sent.`,
        inChat: REPAIR,
        again: REPAIR,
      };
    }
    return inUse.refusal;
  }

  /** `fresh`, a wrapper around `given` that only the caller holds, sends nothing while the rules refuse `given`. */
  guard(fresh: ModelProvider, given: ModelProvider): ModelProvider {
    const { generate, stream } = fresh;
    const admit = (): void => {
      const refusal = this.advice(given);
      if (refusal !== undefined) throw new RulesRefusedError(refusal);
    };
    fresh.generate = async (request) => {
      admit();
      return await Reflect.apply(generate, fresh, [request]);
    };
    if (stream !== undefined) {
      fresh.stream = async function* (request) {
        admit();
        yield* Reflect.apply(stream, fresh, [request]);
      };
    }
    return fresh;
  }
}

function refused(reason: string): RefusedModelAdvice {
  return {
    what: `Blocked by managed settings: ${reason.replace(/^Blocked by managed settings: /u, "")} Nothing was sent.`,
    inChat: CHOOSE,
    again: "Run this command again with a permitted --model, or ask your administrator.",
  };
}

/** Which file cannot be read, and where the mistake is. */
const problem = (managed: LoadedManagedSettings): string =>
  `${managed.errors.join("; ").replace(/[.\s]+$/u, "") || "The managed settings cannot be read"}.`;
