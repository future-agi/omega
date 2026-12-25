/**
 * Tells of the waits of a model call that nobody would see: those of a provider that keeps a retry of its own inside, such
 * as a gateway, and those of a command without a chat. Without it a call would look busy for as long as a rate limit is
 * waited out. Every command loads this file at its start, so what only a waiting call needs is loaded then.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  carryModelProviderDefaults,
  linkWrappedProviderForDetection,
  type ModelProvider,
  type ModelRetryOptions,
} from "@omega/core";
import { readWithin } from "./model-call-account.js";

type WaitCallbacks = Required<Pick<ModelRetryOptions, "onRetry" | "onRetryResume">>;
const innerWaits = new AsyncLocalStorage<WaitCallbacks>();

/** For the retry inside: tells its waits to the chat or command whose call it is. */
export const tellChatOfWaits: WaitCallbacks = {
  onRetry: (info) => innerWaits.getStore()?.onRetry(info),
  onRetryResume: (info) => innerWaits.getStore()?.onRetryResume(info),
};

/**
 * `provider`, with the waits inside it told to `callbacks`. Which of them are worth a line is the listener's to say: the
 * others are short. It must be a wrapper the caller owns, because its methods are replaced; {@link ownCopyOf} makes one.
 */
export function hearInnerWaits(
  provider: ModelProvider,
  callbacks: Pick<ModelRetryOptions, "onRetry" | "onRetryResume">,
): ModelProvider {
  const { generate, stream } = provider;
  const heard: WaitCallbacks = {
    onRetry: (info) => callbacks.onRetry?.(info),
    onRetryResume: (info) => callbacks.onRetryResume?.(info),
  };
  const within = <T>(step: () => T): T => innerWaits.run(heard, step);
  provider.generate = (request) => within(() => generate.call(provider, request));
  if (stream !== undefined)
    provider.stream = (request) => readWithin(within, () => stream.call(provider, request));
  return provider;
}

/** A provider with all that `provider` has, whose methods the caller may replace: the given one can be frozen, and others use it. */
export function ownCopyOf(provider: ModelProvider): ModelProvider {
  const method = (value: unknown): PropertyDescriptor => ({
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  const { stream } = provider;
  const copy = Object.create(Object.getPrototypeOf(provider) as object | null, {
    ...Object.getOwnPropertyDescriptors(provider),
    generate: method((request: Parameters<ModelProvider["generate"]>[0]) =>
      provider.generate(request),
    ),
    ...(stream === undefined
      ? {}
      : {
          stream: method((request: Parameters<typeof stream>[0]) => stream.call(provider, request)),
        }),
  }) as ModelProvider;
  carryModelProviderDefaults(provider, copy);
  return linkWrappedProviderForDetection(copy, provider);
}

/**
 * For commands that have no chat to show it in: tells on stderr how long a call waits for a limit or an overload of the
 * provider to pass. However many calls wait at once, one line stands until its own wait is over.
 */
export function sayProviderPause(
  write: (text: string) => unknown = (text) => process.stderr.write(text),
): NonNullable<ModelRetryOptions["onRetry"]> {
  let quietUntil = 0;
  return ({ error, delayMs }) => {
    const now = Date.now();
    void Promise.all([import("./turn-retry-reason.js"), import("./asked-wait.js")]).then(
      ([{ providerPause }, { waitInWords }]) => {
        const pause = providerPause(error);
        if (pause === undefined || now < quietUntil) return;
        quietUntil = now + delayMs;
        write(`omega: ${pause}; trying again in ${waitInWords(delayMs)}.\n`);
      },
      () => undefined, // the call waits without the line
    );
  };
}
