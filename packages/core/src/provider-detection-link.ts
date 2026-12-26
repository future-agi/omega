/**
 * A detection-only link from a provider wrapper to the provider it wraps.
 *
 * Omega's own wrappers that expose no physical map over a leaf (the exact and semantic response caches, the society
 * token budget, the spend-ledger and run-cap leaf wrappers, and the CLI's id and output-cap
 * wrappers) copy what a caller reads and hide the rest of the provider they wrap. Each records `wrapper -> provider`
 * here, so remote-effects detection (`attemptRemoteEffectsRetryRefusal`) can reach and classify the wrapped provider
 * itself.
 *
 * Pinned member routing and Studio's model policy also use this link to inspect what a wrapper sends to. The link does
 * not route a call, rebuild a provider or change what a wrapper exposes. Its exports are internal to Omega's own packages.
 */
const detectionLinks = ((globalThis as Record<symbol, unknown>)[Symbol.for("omega.providerDetectionLinks.v1")] ??=
  new WeakMap<object, object>()) as WeakMap<object, object>; // one for every copy of core in this process

const capturedPrototypeOf = Object.getPrototypeOf;
const realmObjectPrototype = Object.prototype;

/** How many prototypes below a provider are searched for a link (an `Object.create` layer over a linked wrapper). */
const MAX_LINK_PROTOTYPE_DEPTH = 32;

/** Records for provider inspection that `wrapper` wraps `provider`, and returns `wrapper`. */
export function linkWrappedProviderForDetection<T extends object>(wrapper: T, provider: object): T {
  if (wrapper !== provider) detectionLinks.set(wrapper, provider);
  return wrapper;
}

/**
 * The provider `wrapper` was linked to by {@link linkWrappedProviderForDetection}, or undefined. A layer built with
 * `Object.create` over a linked wrapper reads its base's link, the way field reads see the base's fields: the prototype
 * chain is searched up to `Object.prototype`. Throws when the chain is longer than the bound, so detection fails closed.
 * Callers that attest a route can check the intervening layers before accepting an inherited link.
 */
export function wrappedProviderForDetection(
  wrapper: object,
  checkInheritedLink?: (holder: object, layers: readonly object[]) => void
): object | undefined {
  const layers: object[] | undefined = checkInheritedLink === undefined ? undefined : [];
  let holder: object | null = wrapper;
  for (let depth = 0; holder !== null && holder !== realmObjectPrototype; depth += 1) {
    if (depth > MAX_LINK_PROTOTYPE_DEPTH) throw new Error("provider prototype chain too deep to read a detection link");
    const linked = detectionLinks.get(holder);
    if (linked !== undefined) {
      if (layers?.length) checkInheritedLink?.(holder, layers);
      return linked;
    }
    layers?.push(holder);
    holder = capturedPrototypeOf(holder) as object | null;
  }
  return undefined;
}
