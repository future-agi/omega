import { A2AClientError, maskKnownSecretSpellingsInJson, secretValueSpellingsOf, secretValueSpellingsWithPercentForm, type JsonObject, type JsonValue } from "@omega/core";

/** Host-only references, resolved once when the remote session is constructed. Never model input. */
export interface RemoteA2aOAuthConfig {
  readonly tokenUrl: string;
  readonly clientIdRef: { readonly env: string };
  readonly clientSecretRef: { readonly env: string };
  readonly scopes?: readonly string[];
  readonly audience?: string;
}
type FailureKind = "credential_unavailable" | "authentication_error" | "invalid_agent_response";
function fail(kind: FailureKind): never { throw new A2AClientError(`Remote A2A OAuth: ${kind}.`); }
const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
const formEncode = (value: string): string => new URLSearchParams({ value }).toString().slice("value=".length);

/** Host admission is not necessarily cooperative; a stopped operation must never resume transport later. */
async function admit(value: string, callback: (value: string) => void | Promise<void>, signal?: AbortSignal): Promise<void> {
  let stop!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new Error("Remote A2A OAuth: credential_unavailable."));
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
  try {
    await Promise.race([stopped, Promise.resolve().then(() => { signal?.throwIfAborted(); return callback(value); })]);
    signal?.throwIfAborted();
  } catch { fail("credential_unavailable"); }
  finally { signal?.removeEventListener("abort", stop); }
}

/** Consume once, within the core operation's deadline and byte cap; never retain peer text in an error. */
async function readJson(response: Response, maxBytes: number, kind: FailureKind, signal?: AbortSignal): Promise<{ text: string; value: JsonObject }> {
  const reader = response.body?.getReader();
  if (!reader) return fail(kind);
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "", size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return fail(kind);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const value = object(JSON.parse(text));
    return value ? { text, value } : fail(kind);
  } catch { return fail(kind); }
  finally { signal?.removeEventListener("abort", cancel); cancel(); reader.releaseLock(); }
}

/** Validate declarations only; a card never supplies or overrides the host's token endpoint. */
function validateCard(card: JsonObject, tokenUrl: string): void {
  for (const raw of Object.values(object(card.securitySchemes) ?? {})) {
    const scheme = object(raw);
    const oauth = object(scheme?.oauth2SecurityScheme) ?? (scheme?.type === "oauth2" ? scheme : undefined);
    const flow = object(object(oauth?.flows)?.clientCredentials);
    if (!flow) continue; // No declaration is required; this is not general v1 auth-policy enforcement.
    try {
      if (typeof flow.tokenUrl !== "string" || new URL(flow.tokenUrl).href !== tokenUrl) fail("authentication_error");
    } catch { fail("authentication_error"); }
  }
}

/**
 * Decorates only the private v1 client's fetch: core still owns discovery caching, interface validation and timeouts.
 * A retry is possible only at the HTTP boundary, before any response frames, after a definite RPC 401.
 */
export function createRemoteA2aOAuth(config: RemoteA2aOAuthConfig, deps: {
  origin: string;
  maxResponseBytes: number;
  fetch?: typeof fetch;
  env?: Readonly<Record<string, string | undefined>>;
  admitHeldValue?: (value: string) => void | Promise<void>;
}) {
  const fetchImpl = deps.fetch ?? fetch;
  const held = new Set<string>(), formSpellings = new Map<string, string>();
  let agentOrigin: string | undefined, tokenUrl: string | undefined, clientId: string | undefined, clientSecret: string | undefined;
  let form: string | undefined;
  // Resolve once; changing environment values later cannot silently change this session's OAuth identity.
  try {
    clientId = deps.env?.[config.clientIdRef.env];
    clientSecret = deps.env?.[config.clientSecretRef.env];
    for (const value of [clientId, clientSecret]) if (value) { held.add(value); held.add(formEncode(value)); formSpellings.set(value, formEncode(value)); }
    const base = new URL(deps.origin), endpoint = new URL(config.tokenUrl);
    const localHttp = base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname) && endpoint.origin === base.origin;
    if (base.username || base.password || endpoint.username || endpoint.password || endpoint.hash ||
      (endpoint.protocol !== "https:" && !localHttp) ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.clientIdRef.env) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.clientSecretRef.env) ||
      !clientId?.trim() || !clientSecret?.trim() || !deps.admitHeldValue ||
      !Number.isSafeInteger(deps.maxResponseBytes) || deps.maxResponseBytes <= 0 ||
      (config.scopes !== undefined && (!Array.isArray(config.scopes) || config.scopes.some((scope) => typeof scope !== "string" || !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope)))) ||
      (config.audience !== undefined && (typeof config.audience !== "string" || !config.audience.trim()))) throw new Error();
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    if (config.scopes?.length) body.set("scope", config.scopes.join(" "));
    if (config.audience !== undefined) body.set("audience", config.audience);
    agentOrigin = base.origin;
    tokenUrl = endpoint.href;
    form = body.toString();
  } catch { /* Invalid configuration is refused on use, with no raw URL or credential diagnostics. */ }

  let cached: { value: string; expiresAt: number } | undefined;
  let inFlight: { controller: AbortController; promise: Promise<string>; waiters: number } | undefined;
  // Correlate by the host-created RPC ID, never by a session-global "last request" flag.
  const operations = new Map<string, { dispatched: boolean }>();
  const trackRpc = (id: string) => {
    const operation = { dispatched: false, finish: () => { operations.delete(id); } };
    operations.set(id, operation);
    return operation;
  };
  const mask = (value: JsonValue): JsonValue => [...held].sort((a, b) => b.length - a.length)
    .reduce((result, secret) => maskKnownSecretSpellingsInJson(result, formSpellings.has(secret)
      // Form-encoded credential spellings are matched with percent escapes in any hex case.
      ? secretValueSpellingsWithPercentForm(secret, formSpellings.get(secret)!) : secretValueSpellingsOf(secret)), value);
  const failureKind = (error: unknown): FailureKind | undefined => {
    if (!(error instanceof A2AClientError)) return undefined;
    return (["credential_unavailable", "authentication_error", "invalid_agent_response"] as const)
      .find((kind) => error.message === `Remote A2A OAuth: ${kind}.`);
  };
  async function credentials(signal?: AbortSignal): Promise<void> {
    if (!agentOrigin || !tokenUrl || !form || !clientId || !clientSecret || !deps.admitHeldValue) fail("credential_unavailable");
    await admit(clientId, deps.admitHeldValue, signal);
    await admit(clientSecret, deps.admitHeldValue, signal);
  }
  async function grant(signal: AbortSignal): Promise<string> {
    try {
      const startedAt = Date.now();
      const basic = Buffer.from(`${formEncode(clientId!)}:${formEncode(clientSecret!)}`, "utf8").toString("base64");
      held.add(basic);
      const response = await fetchImpl(tokenUrl!, { method: "POST", redirect: "manual", credentials: "omit", ...(signal ? { signal } : {}),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}` }, body: form! });
      if (!response.ok || response.redirected || response.type === "opaqueredirect") {
        void response.body?.cancel().catch(() => undefined);
        return fail("credential_unavailable");
      }
      const { value } = await readJson(response, deps.maxResponseBytes, "credential_unavailable", signal);
      const accessToken = value.access_token;
      if (typeof accessToken === "string" && accessToken) held.add(accessToken);
      if (typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(accessToken) ||
        typeof value.token_type !== "string" || value.token_type.toLowerCase() !== "bearer" ||
        typeof value.expires_in !== "number" || !Number.isFinite(value.expires_in) || value.expires_in <= 0) return fail("credential_unavailable");
      const lifetime = value.expires_in * 1000;
      const expiresAt = startedAt + lifetime - Math.min(30_000, lifetime * 0.1);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return fail("credential_unavailable");
      await admit(accessToken, deps.admitHeldValue!, signal);
      signal?.throwIfAborted();
      if (expiresAt <= Date.now()) return fail("credential_unavailable");
      cached = { value: accessToken, expiresAt };
      return accessToken;
    } catch { return fail("credential_unavailable"); }
  }
  async function token(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    cached = undefined;
    if (!inFlight) {
      const controller = new AbortController();
      const active = { controller, promise: grant(controller.signal), waiters: 0 };
      inFlight = active;
      const settled = (): void => { if (inFlight === active) inFlight = undefined; };
      void active.promise.then(settled, settled);
    }
    const active = inFlight;
    active.waiters += 1;
    let stop!: () => void;
    const stopped = new Promise<never>((_resolve, reject) => {
      stop = () => reject(new A2AClientError("Remote A2A OAuth: credential_unavailable."));
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
    });
    try {
      const value = await Promise.race([active.promise, stopped]);
      signal?.throwIfAborted();
      return value;
    } finally {
      signal?.removeEventListener("abort", stop);
      // A caller's deadline ends only its wait, unless nobody needs the grant anymore.
      if (--active.waiters === 0 && inFlight === active) {
        inFlight = undefined;
        active.controller.abort();
      }
    }
  }
  const wrappedFetch: typeof fetch = async (input, init = {}) => {
    await credentials(init.signal ?? undefined);
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== agentOrigin || url.username || url.password || !["GET", "POST"].includes(init.method ?? "")) fail("authentication_error");
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.delete("Authorization");
    headers.delete("Proxy-Authorization");
    if (init.method === "GET") {
      const response = await fetchImpl(input, { ...init, headers, redirect: "manual", credentials: "omit" });
      if (!response.ok || response.redirected || response.type === "opaqueredirect") return response;
      const { text, value } = await readJson(response, deps.maxResponseBytes, "invalid_agent_response", signal);
      validateCard(value, tokenUrl!);
      return new Response(text, { status: response.status, headers: response.headers });
    }
    const rpcId = object(JSON.parse(String(init.body)))?.id;
    const operation = typeof rpcId === "string" ? operations.get(rpcId) : undefined;
    let bearer = await token(signal);
    const dispatch = (): Promise<Response> => {
      signal?.throwIfAborted();
      const rpcHeaders = new Headers(headers);
      rpcHeaders.set("Authorization", `Bearer ${bearer}`);
      // Do not catch transport exceptions here: an RPC may already have taken effect.
      if (operation) operation.dispatched = true;
      return fetchImpl(input, { ...init, headers: rpcHeaders, redirect: "manual", credentials: "omit" });
    };
    let response = await dispatch();
    if (response.status === 401 && !response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      // This attempt was definitely rejected; refresh preparation cannot make its outcome ambiguous.
      if (operation) operation.dispatched = false;
      if (cached?.value === bearer) cached = undefined;
      bearer = await token(signal);
      response = await dispatch();
      if (response.status === 401 && cached?.value === bearer) cached = undefined;
    }
    return response;
  };
  return { fetch: wrappedFetch, mask, failureKind, trackRpc };
}
