/**
 * The provider and model that last answered in a saved chat, and who paid. They are kept with the chat, so that it goes on
 * there when the same person opens it again, whatever new chats start on by then. Ids only: no key, no name of an account,
 * no address but the host of a server that is no known provider's. A chat is a file of the project, which others can write too: on a router the model says who reads the chat,
 * and everywhere it says what a message costs. So the route is signed with a key of the person's own home, for this chat.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  DurableRunPatch,
  DurableRunRecord,
  DurableRunStore,
  JsonObject,
  ModelProvider,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { routeBilling } from "../providers/resolve-selection.js";
import { approvalKey } from "./approval-rules.js";
import { loadModelRegistry } from "../connect/model-registry-overlay.js";
import { loadCustomProviders } from "./custom-providers.js";
import { goOnCommand } from "./go-on-command.js";
import { modelName } from "./model-name.js";
import { AT_A_PROVIDER, ON_THIS_COMPUTER } from "./places-of-words.js";
import { chatProviderBackendId } from "./provider-catalog-data.js";
import { mayGoAlong, placeOfModel } from "./words-of-chats.js";

const CHAT_ROUTE_METADATA_KEY = "chatRoute";
/** Where the last message went, written before it went there, when that was no provider. It counts before the other. */
const CHAT_SAID_AT_METADATA_KEY = "chatSaidAt";
const CHAT_ROUTE_PROTOCOL = "omega-chat-route/v1";
const ROUTE_ID_MAX_CHARS = 200;

type PaidProvider = Pick<ModelProvider, "route" | "billingSource">;

/** What pays for the calls of a provider: the subscription of a sign-in, the gateway, or a key (also a server that takes none). */
type ModelPayer = "key" | NonNullable<ReturnType<typeof routeBilling>>;

function modelPayer(provider: PaidProvider): ModelPayer {
  // One gateway key can stand in for the key of a provider; the route then does not say so.
  return provider.billingSource === "managed" ? "gateway" : (routeBilling(provider.route) ?? "key");
}

export interface ChatSessionRoute {
  /** As `--backend` takes it. */
  readonly provider: string;
  /** As `--model` takes it beside that. */
  readonly model: string;
  readonly payer: ModelPayer;
  /** OpenAI alone has two endpoints: `api` takes a key, `codex` the ChatGPT sign-in. */
  readonly endpoint?: "api" | "codex";
}

/**
 * Where the messages of a chat go that runs on `provider`, known to the chat as `backend` and `model`. A chat that was started with
 * `--model mistral/<model>` alone is known as "echo", the name of the demo: then the provider that runs says its own.
 */
export function chatSessionRoute(
  backend: string,
  model: string,
  provider: PaidProvider,
): ChatSessionRoute {
  const id = chatProviderBackendId(
    backend === "echo" ? (provider.route?.providerId ?? backend) : backend,
  );
  const sent = provider.route?.providerId === id ? provider.route : undefined;
  const endpoint = id === "openai" ? sent?.endpointId : undefined;
  return {
    provider: id,
    model: sent?.modelId ?? model,
    payer: modelPayer(provider),
    ...(endpoint === "api" || endpoint === "codex" ? { endpoint } : {}),
  };
}

/** The route as a chat's file has it. Whether this person's Omega wrote it, {@link isOwnSessionRoute} says. */
export interface SavedSessionRoute extends ChatSessionRoute {
  readonly recordId: string;
  readonly signature?: string;
  /** Where its model was when it answered (words-of-chats.ts). */
  readonly place?: string;
}

const endpointOf = (route: ChatSessionRoute): ChatSessionRoute["endpoint"] =>
  ownField(route, "endpoint");

const routeSignature = (
  key: Buffer,
  recordId: string,
  route: ChatSessionRoute & { readonly place?: string },
): string =>
  createHmac("sha256", key)
    .update(
      JSON.stringify([
        CHAT_ROUTE_PROTOCOL,
        recordId,
        route.provider,
        route.model,
        route.payer,
        endpointOf(route) ?? null,
        // Without a place there is no member for it.
        ...(route.place === undefined ? [] : [route.place]),
      ]),
    )
    .digest("hex");

/** Whether the Omega of this person, with the same home, kept this route for this very chat after an answer. */
export function isOwnSessionRoute(route: SavedSessionRoute, env: NodeJS.ProcessEnv): boolean {
  const key = approvalKey(env);
  if (key === undefined || route.signature === undefined) return false;
  const [expected, found] = [routeSignature(key, route.recordId, route), route.signature].map(
    (text) => Buffer.from(text),
  );
  return expected!.length === found!.length && timingSafeEqual(expected!, found!);
}

export const sameSessionRoute = (a: ChatSessionRoute | undefined, b: ChatSessionRoute): boolean =>
  a !== undefined &&
  a.provider === b.provider &&
  a.model === b.model &&
  a.payer === b.payer &&
  endpointOf(a) === endpointOf(b);

type RouteAtPlace = ChatSessionRoute & { readonly place: string };

/** What this window knows of the record of a chat. */
interface KnownRoute {
  /** What stood there when it read the chat, or after it wrote there. */
  readonly stood: string;
  /** What it wrote last, so that a chat that stays where it is writes nothing. */
  readonly written?: RouteAtPlace;
}
const knownRoutes = new WeakMap<DurableRunStore, Map<string, KnownRoute>>();
const knownRoute = (store: DurableRunStore, recordId: string): KnownRoute | undefined =>
  knownRoutes.get(store)?.get(recordId);

function know(store: DurableRunStore, recordId: string, route: KnownRoute): void {
  knownRoutes.set(store, (knownRoutes.get(store) ?? new Map()).set(recordId, route));
}

const standing = (metadata: JsonObject | undefined): string =>
  JSON.stringify(
    [CHAT_SAID_AT_METADATA_KEY, CHAT_ROUTE_METADATA_KEY].map(
      (key) => ownField(metadata ?? {}, key) ?? null,
    ),
  );

/**
 * This window goes on with the chat of `record` as it was read, and where it goes from here is for all of that. What another
 * window says in the chat from now on is news to it.
 */
export function routeWasRead(store: DurableRunStore, record: DurableRunRecord): void {
  know(store, record.id, { stood: standing(record.metadata) });
}

/** A store that can change a record from its current content in one step (session-store-v2.ts). */
type ReadModifyWriteStore = DurableRunStore & {
  updateFrom(
    id: string,
    patch: (current: DurableRunRecord) => DurableRunPatch,
  ): Promise<DurableRunRecord>;
};

export const canReadModifyWrite = (store: DurableRunStore): store is ReadModifyWriteStore =>
  typeof (store as Partial<ReadModifyWriteStore>).updateFrom === "function";

/**
 * Writes where the words of this window go. Not when another window of the same chat said something since that may not go there: it is
 * in the chat too, and nobody chose to send it.
 */
async function writeRoute(
  store: DurableRunStore,
  recordId: string,
  written: RouteAtPlace,
  env: NodeJS.ProcessEnv,
  change: JsonObject,
): Promise<void> {
  const stood = knownRoute(store, recordId)?.stood;
  /** Where another window said something that this one has not read. */
  let news: SavedSessionRoute | undefined;
  const mayWrite = (now: DurableRunRecord): boolean => {
    const isNews = stood !== undefined && stood !== standing(now.metadata);
    news = isNews ? savedSessionRoute(now) : undefined;
    return news === undefined || mayOpenAt(news, written.place, env);
  };
  const before = await store.get(recordId);
  if (before === undefined || !mayWrite(before)) return;
  let isWritten = true;
  const patch = (now: DurableRunRecord): DurableRunPatch => {
    isWritten = mayWrite(now);
    return isWritten ? { metadata: change } : {};
  };
  const saved = canReadModifyWrite(store)
    ? await store.updateFrom(recordId, patch)
    : await store.update(recordId, { metadata: change });
  if (!isWritten) return;
  // A message of this window beside it does not make it read: what this window says at a provider later still leaves it out.
  const isUnread = news !== undefined && !mayOpenAt(news, AT_A_PROVIDER, env);
  const known = isUnread && stood !== undefined ? stood : standing(saved.metadata);
  know(store, recordId, { stood: known, written });
}

/** Keeps the route of the answer that just came with its chat. The offline echo is no model. A chat that cannot be saved stays as it is. */
export async function saveSessionRoute(
  store: DurableRunStore,
  recordId: string,
  route: ChatSessionRoute,
  env: NodeJS.ProcessEnv,
  place: string = placeOfModel(route.provider, route.model, env),
): Promise<void> {
  const last = knownRoute(store, recordId)?.written;
  if (route.provider === "echo" || (last?.place === place && sameSessionRoute(last, route))) return;
  try {
    const there = keptAt(route, place);
    const signature = routeSignature(approvalKey(env, "make")!, recordId, there);
    const kept = { ...there, signature };
    await writeRoute(store, recordId, { ...route, place }, env, {
      [CHAT_ROUTE_METADATA_KEY]: kept,
      [CHAT_SAID_AT_METADATA_KEY]: null,
    });
  } catch {
    // The next answer tries again.
  }
}

/** Nothing where the home cannot keep a key: what is not signed still says that a chat is no provider's. */
function signed(
  there: ChatSessionRoute & { readonly place: string },
  recordId: string,
  env: NodeJS.ProcessEnv,
): { readonly signature?: string } {
  try {
    return { signature: routeSignature(approvalKey(env, "make")!, recordId, there) };
  } catch {
    return {};
  }
}

/** A local server can name a model by the whole path of its file. Without a name that can be kept the chat still says where it ran. */
const keptAt = (route: ChatSessionRoute, place: string) => ({
  ...route,
  ...(place !== AT_A_PROVIDER && routeId(route.model) === undefined
    ? { model: route.provider }
    : {}),
  place,
});

/**
 * Keeps where a message goes, before it goes there, when that is no provider's: a chat can end without an answer, and a chat of
 * a script is opened again too. Each message says it anew, with its time, so that another window of the chat sees that more was said.
 */
export async function saveWhereItIsSaid(
  store: DurableRunStore,
  recordId: string,
  route: ChatSessionRoute,
  env: NodeJS.ProcessEnv,
  place: string,
): Promise<void> {
  if (route.provider === "echo" || place === AT_A_PROVIDER) return;
  const there = keptAt(route, place);
  try {
    await writeRoute(store, recordId, { ...route, place }, env, {
      [CHAT_SAID_AT_METADATA_KEY]: {
        ...there,
        ...signed(there, recordId, env),
        at: new Date().toISOString(),
      },
    });
  } catch {
    // A chat that cannot be saved cannot be opened again either.
  }
}

/** Where the last words of a chat went. */
export function savedSessionRoute(record: DurableRunRecord): SavedSessionRoute | undefined {
  return routeIn(record, CHAT_SAID_AT_METADATA_KEY) ?? routeIn(record, CHAT_ROUTE_METADATA_KEY);
}

function routeIn(record: DurableRunRecord, key: string): SavedSessionRoute | undefined {
  const raw = record.metadata === undefined ? undefined : ownField(record.metadata, key);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const field = (name: string): unknown => ownField(raw as JsonObject, name);
  const provider = routeId(field("provider"));
  const model = routeId(field("model"));
  const payer = field("payer");
  const endpoint = field("endpoint");
  const signature = field("signature");
  const place = routeId(field("place"));
  if (provider === undefined || model === undefined) return undefined;
  if (payer !== "key" && payer !== "plan" && payer !== "gateway") return undefined;
  return {
    provider,
    model,
    payer,
    ...(endpoint === "api" || endpoint === "codex" ? { endpoint } : {}),
    recordId: record.id,
    ...(typeof signature === "string" ? { signature } : {}),
    ...(place === undefined ? {} : { place }),
  };
}

/** A fork has the messages of the chat `from`, so it goes on where that one does, also before its first own answer. */
export async function keepSessionRouteInFork(
  store: DurableRunStore,
  from: string,
  fork: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const record = await Promise.resolve(store.get(from)).catch(() => undefined);
  const route = record === undefined ? undefined : savedSessionRoute(record);
  if (route === undefined) return;
  if (!isOwnSessionRoute(route, env)) {
    // Not to be gone on with, but the copy says as well where the chat ran.
    const { recordId: _record, signature: _none, ...unsigned } = route;
    const metadata = { [CHAT_ROUTE_METADATA_KEY]: unsigned };
    if (route.place !== undefined && route.place !== AT_A_PROVIDER)
      await Promise.resolve(store.update(fork, { metadata })).catch(() => undefined);
    return;
  }
  const { recordId: _from, signature: _of, place, ...kept } = route;
  await saveSessionRoute(store, fork, kept, env, place);
}

/** An id that a later start is given behind `--backend` or `--model`: it must not read as a flag, nor write to the terminal. */
const routeId = (value: unknown): string | undefined =>
  typeof value === "string" &&
  /^[^\p{C}\p{Zl}\p{Zp}-][^\p{C}\p{Zl}\p{Zp}]*$/u.test(value) &&
  value.trim() === value &&
  value.length <= ROUTE_ID_MAX_CHARS
    ? value
    : undefined;

const PAID_BY: Readonly<Record<ModelPayer, (provider: string) => string>> = {
  plan: (provider) => `your ${provider === "openai" ? "ChatGPT" : provider} sign-in`,
  gateway: () => "the gateway",
  key: () => "an API key",
};

/** Why a chat does not go on over `provider`: somebody else would pay than the one its messages were billed to. */
export function otherPayer(route: ChatSessionRoute, provider: PaidProvider): string | undefined {
  const now = chatSessionRoute(route.provider, route.model, provider);
  const ran = endpointOf(route);
  const goes = endpointOf(now);
  if (now.payer === route.payer && (ran === undefined || goes === undefined || goes === ran))
    return undefined;
  return `it was paid by ${PAID_BY[route.payer](route.provider)}, and here ${PAID_BY[now.payer](route.provider)} would pay`;
}

export const sessionRouteName = ({ provider, model }: ChatSessionRoute): string =>
  model === provider ? model : `${provider}/${model}`;

/** Whether the chat of `route` may be opened where the messages go to `place`: from a model of the person's own computer not by itself. */
export const mayOpenAt = (
  route: SavedSessionRoute,
  place: string,
  env: NodeJS.ProcessEnv,
): boolean => {
  // What the person's own Omega wrote is sure. Of any other file it has to be true by the name of the provider too.
  const isSure = route.place !== undefined && isOwnSessionRoute(route, env);
  const byName = isSure ? undefined : placeOfModel(route.provider, route.model, env);
  return [route.place, byName].every((ranAt) => ranAt === undefined || mayGoAlong(ranAt, place));
};

/**
 * Said in the place of opening it. The command that goes on where it ran stands first; the other one is the person's own word.
 * `inChat`: another chat is open, and stays.
 */
export function sessionRouteStays(
  route: SavedSessionRoute,
  chat: string,
  to: string,
  env: NodeJS.ProcessEnv,
  {
    why,
    inChat,
    script,
    place,
  }: {
    readonly why?: string;
    readonly inChat?: true;
    readonly script?: boolean;
    readonly place?: string;
  } = {},
): string {
  const ranAt = route.place ?? placeOfModel(route.provider, route.model, env);
  const hostOf = (at?: string): string | undefined => /^own:(.*[.:].*)$/u.exec(at ?? "")?.[1];
  const host = hostOf(ranAt);
  const where =
    ranAt === ON_THIS_COMPUTER
      ? "this computer"
      : host === undefined
        ? "a server that Omega does not know"
        : `the server ${host}`;
  const there = hostOf(place) === undefined ? to : `${to} at ${hostOf(place)}`;
  const command = (backend: string, model?: string): string => {
    const { command: line, note } = goOnCommand({
      session: chat,
      route: { backend, model },
      ...(script === true ? { message: true } : {}),
    });
    return `${line}${note === "" ? "" : `\n    ${note}`}`;
  };
  const model = route.model === route.provider ? undefined : route.model;
  const first = inChat === true ? "leave this chat with /exit, then " : "";
  return [
    `This chat ran on ${sessionRouteName(route)} on ${where}, so it was not opened on ${there}: all of it would go there. Nothing was sent.${why === undefined ? "" : ` It cannot go on where it was: ${why.trim().replace(/[.\s]+$/u, "")}.`}`,
    `  To open it where it ran: ${first}${command(route.provider, model)}`,
    `  To send all of it to ${there}: ${first}${command(to)}`,
  ].join("\n");
}

/** What a person called a service of their own. Its id, `local-8000`, and the address in the place of a name are none of their words. */
function givenServiceName(
  id: string,
  env: NodeJS.ProcessEnv,
  projectRoot: string | undefined,
): string | undefined {
  try {
    const service = loadModelRegistry({
      env,
      ...(projectRoot === undefined ? {} : { projectRoot }),
    }).providers.find((provider) => provider.id === id);
    const label =
      service?.label ?? loadCustomProviders(env).find((provider) => provider.id === id)?.label;
    return label === undefined || label === id || service?.baseUrl.includes(label) === true
      ? undefined
      : label;
  } catch {
    return undefined; // the name is left out, the chat goes on all the same
  }
}

/** Said when a chat that is opened again goes on where it was. */
export function sessionRouteKept(
  route: ChatSessionRoute,
  env: NodeJS.ProcessEnv,
  projectRoot?: string,
): string {
  const service = givenServiceName(route.provider, env, projectRoot);
  const model = route.model === route.provider ? undefined : modelName(route.model);
  const name = [model, service].filter((part) => part !== undefined).join(" at ");
  return `This chat goes on with ${name === "" ? "its own model" : name}, as before.`;
}

/** Said when a chat that is opened again cannot go on where it was. `now` answers instead; undefined when nothing does. */
export const sessionRouteLost = (
  route: ChatSessionRoute,
  why: string,
  now?: ChatSessionRoute,
): string =>
  `This chat ran on ${sessionRouteName(route)}. It cannot go on there: ${why.trim().replace(/[.\s]+$/u, "")}.${now === undefined || now.provider === "echo" ? "" : ` It goes on with ${sessionRouteName(now)}.`}`;

/** The names to try for `--model` beside `--backend`: openai takes the ChatGPT sign-in before a key, only the whole name is sure of the key. */
export const sessionRouteModelNames = (route: ChatSessionRoute): readonly string[] => {
  const endpoint = endpointOf(route);
  return endpoint === undefined
    ? [route.model]
    : [route.model, `openai/${endpoint}/${route.model}`];
};
