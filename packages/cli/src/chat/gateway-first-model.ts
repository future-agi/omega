/**
 * The model that a gateway begins with when nobody named one: the one that Omega takes with a key of OpenAI itself, else of Anthropic, else
 * of Google, as soon as the gateway lists it. The gateway is asked once, at the sign-in or at the first chat after it, and what it said
 * is remembered, so that every start begins with the same model. A newer default of Omega ends that, and so does the next sign-in.
 */
import type { GatewayCatalogModel } from "../gateway-client.js";
import { normalizeGatewayUrl } from "../gateway-auth-store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { insteadOfDefault, rememberInsteadOfDefault } from "./default-model-notice.js";
import { isAllowed } from "./start-default-model.js";

const COMPANIES = ["openai", "anthropic", "google"] as const;
/** The gateway lists none of them. */
const NONE = "-";
/** A person waits. Without an answer in this time the gateway is asked again at the next start. */
const ANSWER_WITHIN_MS = 1_500;

/** The defaults that were looked for. */
const lookedFor = (): string =>
  COMPANIES.map((company) => VENDOR_PROFILES[company].defaultModel).join(" ");
const placeOf = (gatewayUrl: string): string => `gateway ${normalizeGatewayUrl(gatewayUrl)}`;
/** What the first chat after a sign-in of before was answered. It is for chats only: a script gets no line about another price. */
const placeOfChats = (gatewayUrl: string): string =>
  `gateway chat ${normalizeGatewayUrl(gatewayUrl)}`;

/** Whether a listed model is exactly the default of `company`: its bare id, or the id behind a name of that company. */
function isDefaultOf(id: string, company: (typeof COMPANIES)[number]): boolean {
  const { defaultModel, aliases = [] } = VENDOR_PROFILES[company];
  const slash = id.indexOf("/");
  if (slash < 0) return id === defaultModel;
  return id.slice(slash + 1) === defaultModel && [company, ...aliases].includes(id.slice(0, slash));
}

/** The one of `listed` to begin with, as the gateway writes it; undefined when it lists none of the three. */
export function firstOfListed(
  listed: readonly GatewayCatalogModel[],
  env: NodeJS.ProcessEnv,
): GatewayCatalogModel | undefined {
  for (const company of COMPANIES) {
    const found = listed.find(
      ({ id }) => isDefaultOf(id, company) && isAllowed("gateway", id, env),
    );
    if (found !== undefined) return found;
  }
  return undefined;
}

/** `$2 in, $10 out for a million tokens`, where the gateway says it. */
export function priceInWords({ pricing }: GatewayCatalogModel): string | undefined {
  if (pricing === undefined) return undefined;
  const dollars = (amount: number): string => `$${Number(amount.toFixed(2))}`;
  return `${dollars(pricing.inputPerM)} in, ${dollars(pricing.outputPerM)} out for a million tokens`;
}

/**
 * What this gateway began with before, as long as the rules of the organization allow it. `isChat`: a person is there, and is told
 * when it is another model than before.
 */
export function gatewayBeginsWith(
  gatewayUrl: string,
  env: NodeJS.ProcessEnv,
  isChat = false,
): string | undefined {
  const model =
    insteadOfDefault(placeOf(gatewayUrl), lookedFor(), env) ??
    (isChat ? insteadOfDefault(placeOfChats(gatewayUrl), lookedFor(), env) : undefined);
  return model === undefined || model === NONE || !isAllowed("gateway", model, env)
    ? undefined
    : model;
}

export interface AskedGateway {
  readonly gatewayUrl: string;
  readonly authUrl?: string | undefined;
  readonly accessToken: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch | undefined;
}

/** Asks the gateway for its models and remembers the one to begin with. Undefined when it lists none of the three, or does not say. */
export async function askGatewayForFirst(
  asked: AskedGateway,
  place = placeOf(asked.gatewayUrl),
): Promise<GatewayCatalogModel | undefined> {
  const { fetchImpl, ...login } = asked;
  const { ensureFreshGatewayAuth, fetchGatewayModels } = await import("../gateway-client.js");
  const { loadGatewayAuth, resolveGatewayAuthUrl } = await import("../gateway-auth-store.js");
  let activeAccessToken = login.accessToken;
  let activeAuthUrl = login.authUrl;
  const stored = loadGatewayAuth(asked.env);
  if (
    stored !== undefined &&
    stored.authMode === "device" &&
    normalizeGatewayUrl(stored.gatewayUrl) === normalizeGatewayUrl(login.gatewayUrl)
  ) {
    const fresh = await ensureFreshGatewayAuth(stored, {
      env: asked.env,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    }).catch(() => undefined);
    if (fresh !== undefined) {
      activeAccessToken = fresh.accessToken;
      activeAuthUrl = resolveGatewayAuthUrl(fresh);
    }
  }
  let timer: NodeJS.Timeout | undefined;
  const listed = await Promise.race([
    fetchGatewayModels({
      gatewayUrl: login.gatewayUrl,
      ...(activeAuthUrl !== undefined ? { authUrl: activeAuthUrl } : {}),
      accessToken: activeAccessToken,
      env: login.env,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    }).catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ANSWER_WITHIN_MS);
    }),
  ]);
  clearTimeout(timer);
  if (listed === undefined) return undefined;
  const first = firstOfListed(listed, asked.env);
  rememberInsteadOfDefault(place, lookedFor(), first?.id ?? NONE, asked.env);
  return first;
}

/** The same for a sign-in of before, once, at a chat of a person. */
export async function askGatewayOnce(asked: AskedGateway): Promise<void> {
  const forChats = placeOfChats(asked.gatewayUrl);
  const isAnswered = [placeOf(asked.gatewayUrl), forChats].some(
    (place) => insteadOfDefault(place, lookedFor(), asked.env) !== undefined,
  );
  if (!isAnswered) await askGatewayForFirst(asked, forChats);
}
