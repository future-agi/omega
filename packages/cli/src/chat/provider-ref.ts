import type {
  AgentSpec,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
} from "@omega/core";
import { projectModelRequestForProviderToolResultMedia } from "@omega/core";

export type ChatProviderGetter = () => ModelProvider;

export interface ChatProviderRefOptions {
  readonly provider: ModelProvider;
  readonly getProvider?: ChatProviderGetter;
}

export function resolveChatProviderGetter(options: ChatProviderRefOptions): ChatProviderGetter {
  return options.getProvider ?? (() => options.provider);
}

export function createDynamicChatModelProvider(
  getProvider: ChatProviderGetter,
): ModelProvider {
  const wrapped: ModelProvider = {
    get id() {
      return getProvider().id;
    },
    get supports() {
      return getProvider().supports;
    },
    async generate(request: ModelRequest) {
      const provider = getProvider();
      return await provider.generate(projectModelRequestForProviderToolResultMedia(provider, request));
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const provider = getProvider();
      const providerRequest = projectModelRequestForProviderToolResultMedia(provider, request);
      if (provider.stream !== undefined) {
        yield* provider.stream(providerRequest);
        return;
      }
      const response = await provider.generate(providerRequest);
      if (typeof response.content === "string" && response.content.length > 0) {
        yield { kind: "model.stream.delta", content: response.content };
      }
      yield { kind: "model.stream.completed", response };
    },
  };
  Object.defineProperty(wrapped, "toolResultMedia", {
    enumerable: true,
    get: () => getProvider().toolResultMedia,
  });
  // Context sizing must see the selected deployment, not just its public model id.
  // Keep these live like id/supports: the terminal can switch providers between calls.
  Object.defineProperties(wrapped, {
    limits: { enumerable: true, get: () => getProvider().limits },
    route: { enumerable: true, get: () => getProvider().route },
  });
  if (getProvider().keepsTurnHints === true) {
    Object.defineProperty(wrapped, "keepsTurnHints", {
      value: true,
      enumerable: true,
      configurable: true,
    });
  }
  return wrapped;
}

export function createDynamicChatProviderAgentSpec(
  agent: AgentSpec,
  getProvider: ChatProviderGetter,
): AgentSpec {
  return {
    ...agent,
    get model() {
      return getProvider().id;
    },
  };
}
