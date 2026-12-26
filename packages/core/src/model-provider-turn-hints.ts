import type { ModelProvider, ModelRequest } from "./types.js";

/**
 * A fan-in may retain transcript hints only when EVERY possible child opts in. Route policy,
 * modality filtering and circuit breakers can change the selected child between turns, so none
 * of them narrow this declaration. Empty, inherited and accessor declarations do not opt in.
 * Kept separate from route identity/limits so a facade never borrows those from one child.
 * Internal: single-child wrappers get this through modelProviderDeclaration.
 */
export function modelProviderTurnHintsDeclaration(providers: readonly ModelProvider[]): Pick<ModelProvider, "keepsTurnHints"> {
  const keepsTurnHints = providers.length > 0 && providers.every((provider) => {
    const field = Object.getOwnPropertyDescriptor(provider, "keepsTurnHints");
    return field !== undefined && Object.hasOwn(field, "value") && field.value === true;
  });
  return keepsTurnHints ? { keepsTurnHints: true } : {};
}

/**
 * A host can hide tools from the model until they are wanted: the chat sends about a third of its own. Its wrapper holds here what
 * it makes of a request, so a run measures the request that goes out, not the one it built. `Symbol.for`: a host needs no
 * export of this package for it.
 */
const SENT_REQUEST = Symbol.for("omega.model-provider.sent-request");

/** The same for a wrapper in front of that one. */
export function sentRequestDeclaration(provider: ModelProvider): object {
  const sent: unknown = Reflect.get(provider, SENT_REQUEST);
  return typeof sent === "function" ? { [SENT_REQUEST]: sent } : {};
}

/** The tools of `request` that `provider` sends, as the model gets them: what only the host knows of a tool stays here. */
export function toolsSentBy(provider: ModelProvider, request: Pick<ModelRequest, "agent" | "messages" | "tools">): ModelRequest["tools"] {
  const sent: unknown = Reflect.get(provider, SENT_REQUEST);
  const tools = typeof sent === "function" ? (sent(request) as ModelRequest).tools : request.tools;
  return tools.map(({ metadata: _host, ...tool }) => tool);
}
