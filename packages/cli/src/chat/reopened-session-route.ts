import { isChatBackendName } from "../backend-name-refusal.js";
import {
  isLocalServerVendor,
  localServerNotRunningText,
  probeLocalServer,
} from "../connect/local-server-probe.js";
import { resolveChatUserId, resolveProjectId } from "./agent-runtime.js";
import { loadChatConfig } from "./config.js";
import { detectAllProviderOptions } from "./custom-providers.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { optionAddress, remoteChatRouteBlockReason } from "./durable-turn.js";
import { checkHardBudgetRoutePricing, parseMaxBudgetUsdFlag } from "./hard-budget.js";
import { startedWithArgs } from "./kept-backend.js";
import { evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import { AT_A_PROVIDER, ON_THIS_COMPUTER } from "./places-of-words.js";
import { findChatSessionRecord, peekChatSessions } from "./session-controls.js";
import {
  type ChatSessionRoute,
  type SavedSessionRoute,
  chatSessionRoute,
  isOwnSessionRoute,
  mayOpenAt,
  otherPayer,
  sameSessionRoute,
  savedSessionRoute,
  sessionRouteKept,
  sessionRouteLost,
  sessionRouteModelNames,
  sessionRouteStays,
} from "./session-route.js";
import {
  type ChatStartupRuntime,
  type ChatStartupRuntimeResolution,
  chatWorkspaceRoot,
  resolveChatStartupRuntime,
  runningChatEnvironment,
} from "./startup-runtime.js";
import { isTypedAtTerminal } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";
import { payerKnown, personAutoChoice } from "./unnamed-model.js";
import { valueAfter } from "./utils.js";
import { placeOfModel } from "./words-of-chats.js";

/**
 * Whether this launch says itself where the chat goes. A saved default does not count, it is for new chats; nor does a variable with
 * the model of one provider, such as OMEGA_GROQ_MODEL, which says nothing about where.
 */
function routeGiven(args: readonly string[], io: ChatCommandIo, env: NodeJS.ProcessEnv): boolean {
  return (
    io.provider !== undefined ||
    args.some((arg) => /^--(?:backend|model|demo)(?:=|$)/u.test(arg)) ||
    environmentNamesRoute(env)
  );
}

/** Whether the shell says where every chat of it goes. */
export const environmentNamesRoute = (env: NodeJS.ProcessEnv): boolean =>
  ["OMEGA_CHAT_LIVE", "OMEGA_MODEL"].some((name) => Boolean(env[name]?.trim()));

const PAYS: Readonly<Record<ChatSessionRoute["payer"], string>> = {
  key: "API key",
  plan: "sign-in",
  gateway: "gateway login",
};

/**
 * Why a saved chat may not choose `route` for the person who opens it. Its file can have come with the folder, so it decides neither
 * who gets the next message nor who pays: only what this person's own Omega has kept goes on, while they still use the provider.
 */
export async function barredRoute(
  route: SavedSessionRoute,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  io: Pick<ChatCommandIo, "fetch">,
): Promise<string | undefined> {
  const { provider } = route;
  if (!isOwnSessionRoute(route, env))
    return "Omega has no record on this computer that it ran there with your keys";
  if (!directoryTrustAllowsRelaxations({ workspaceRoot, env }))
    return "you have not trusted this folder";
  if (!isChatBackendName(provider, env)) return "that provider is not set up here any more";
  if ((await personAutoChoice(env)).refused.has(provider))
    return `you said no to the only key there is for ${provider}`;
  if (!(await payerKnown(env, route)))
    return `no ${PAYS[route.payer]} for ${provider} is in use on this computer`;
  const place = route.place ?? placeOfModel(provider, route.model, env);
  if (place !== ON_THIS_COMPUTER || !isLocalServerVendor(provider)) return undefined;
  const probe = await probeLocalServer(provider, {
    env,
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  });
  return probe.running ? undefined : localServerNotRunningText(probe);
}

/** Whether the person has said with this very command where the chat goes. What the shell or a saved default says is no word about one chat. */
const saidByHand = (args: readonly string[], io: ChatCommandIo): boolean =>
  io.provider !== undefined || args.some((arg) => /^--(?:backend|model|demo)(?:=|$)/u.test(arg));

/** The route that the chat of `--session` has kept, whoever opens it. */
async function keptRoute(
  args: readonly string[],
  io: ChatCommandIo,
): Promise<SavedSessionRoute | undefined> {
  const sessionId = valueAfter(args, "--session");
  if (sessionId === undefined) return undefined;
  const workspaceRoot = chatWorkspaceRoot(args, io);
  try {
    const env = io.env ?? process.env;
    const records = await (io.sessionStore?.list() ?? peekChatSessions(args, workspaceRoot, env));
    const project = resolveProjectId(args, workspaceRoot);
    const record = findChatSessionRecord(records, sessionId, project, resolveChatUserId(args));
    return record === undefined ? undefined : savedSessionRoute(record);
  } catch {
    return undefined; // the start opens the store itself and says why it cannot
  }
}

/**
 * The provider and model that a chat opened with `--session` or `--continue` goes on with: the ones that last answered in
 * it. Undefined when the launch names its own, when the saved model is `auto`, or when the chat has none, as one saved by
 * an older version. A script keeps the default it has always had, except for a chat that may not be opened there.
 */
export async function reopenedSessionRoute(
  args: readonly string[],
  io: ChatCommandIo,
): Promise<SavedSessionRoute | undefined> {
  const env = io.env ?? process.env;
  if (routeGiven(args, io, env)) return undefined;
  const kept = await keptRoute(args, io);
  if (kept === undefined || !mayOpenAt(kept, AT_A_PROVIDER, env)) return kept;
  if (!isTypedAtTerminal(io)) return undefined;
  const { model } = loadChatConfig(chatWorkspaceRoot(args, io), env);
  return model?.trim().toLowerCase() === "auto" ? undefined : kept;
}

type StartOptions = NonNullable<Parameters<typeof resolveChatStartupRuntime>[2]>;

/**
 * {@link resolveChatStartupRuntime}, where a chat that is opened again goes on with its own provider and model. `typed` is
 * the command line of the person, for a caller whose `args` already name the provider of new chats, and `launched` the one that
 * opened the chat, for a start that is tried again. A chat that ran on a model of the person's own computer is not opened at a
 * provider by itself: neither by the default of new chats nor by a script. It goes on with that model.
 */
export async function resolveStartOfChat(
  args: readonly string[],
  io: ChatCommandIo,
  options: StartOptions = {},
  typed: readonly string[] = args,
  launched: readonly string[] = typed,
): Promise<ChatStartupRuntimeResolution> {
  if (valueAfter(launched, "--model") !== undefined) options = { ...options, modelTyped: true };
  const kept = saidByHand(launched, io) ? undefined : await keptRoute(launched, io);
  const env = io.env ?? process.env;
  if (kept === undefined || mayOpenAt(kept, AT_A_PROVIDER, env))
    return await startWhereItRan(args, io, options, typed);
  const notices: string[] = [];
  const start = await startWhereItRan(
    args,
    io,
    { ...options, onNotice: (line) => notices.push(line) },
    typed,
  );
  const say = (): void => notices.forEach((line) => options.onNotice?.(line));
  if (!start.ok) {
    say();
    return start;
  }
  const { runtime } = start;
  const vendor = runtime.chatVendor ?? runtime.requestedBackend ?? runtime.activeProviderId;
  const place =
    runtime.autoModel === true
      ? AT_A_PROVIDER
      : placeOfModel(vendor, runtime.model, env, runtime.provider);
  if (mayOpenAt(kept, place, env)) {
    say();
    return start;
  }
  const why = runtime.notWhereItRan;
  const to = chatSessionRoute(vendor, runtime.model, runtime.provider).provider;
  const text = sessionRouteStays(kept, valueAfter(launched, "--session")!, to, env, {
    ...(why === undefined ? {} : { why }),
    script: io.oneShot === true,
    place,
  });
  const [summary, ...ways] = text.split("\n");
  return {
    ok: false,
    message: text,
    staysWhereItRan: text,
    actionable: {
      summary: summary!,
      fixes: ways.map((way) => ({ label: "", text: way.trim() })),
    },
    context: {
      ...runtime,
      projectId: resolveProjectId(args, runtime.workspaceRoot),
      backend: to,
    },
  };
}

async function startWhereItRan(
  args: readonly string[],
  io: ChatCommandIo,
  options: StartOptions,
  typed: readonly string[],
): Promise<ChatStartupRuntimeResolution> {
  const route = await reopenedSessionRoute(typed, io);
  if (route === undefined) return await resolveChatStartupRuntime(args, io, options);
  const own = await startOnItsRoute(typed, io, route, options);
  if (typeof own !== "string") return own;
  const start = await resolveChatStartupRuntime(args, io, options);
  if (!start.ok) {
    options.onNotice?.(sessionRouteLost(route, own));
    return start;
  }
  const { chatVendor, requestedBackend, activeProviderId, model, provider } = start.runtime;
  const now = chatSessionRoute(chatVendor ?? requestedBackend ?? activeProviderId, model, provider);
  // What new chats start on can be the very same: then the chat does go on there.
  return sameSessionRoute(route, now)
    ? start
    : withLine({ ...start.runtime, notWhereItRan: own }, sessionRouteLost(route, own, now));
}

const withLine = (runtime: ChatStartupRuntime, line: string): ChatStartupRuntimeResolution => ({
  ok: true,
  runtime: { ...runtime, storedChoiceLine: line, reopenedLine: line },
});

/** The start on `route`, or why it does not go there: the key is gone, the model unknown, a rule forbids it, somebody else would pay. */
async function startOnItsRoute(
  args: readonly string[],
  io: ChatCommandIo,
  route: SavedSessionRoute,
  options: StartOptions,
): Promise<ChatStartupRuntimeResolution | string> {
  const env = io.env ?? process.env;
  const workspaceRoot = chatWorkspaceRoot(args, io);
  const own = runningChatEnvironment(workspaceRoot, io);
  const barred = await barredRoute(route, workspaceRoot, own, io);
  if (barred !== undefined) return barred;
  // What is filled in here is no word of the person: the start hears first what they typed.
  startedWithArgs(args);
  let why = "";
  for (const model of sessionRouteModelNames(route)) {
    const named = [
      "--backend",
      route.provider,
      ...(model === route.provider ? [] : ["--model", model]),
    ];
    const notices: string[] = [];
    let refused: string | undefined;
    try {
      const start = await resolveChatStartupRuntime([...args, ...named], io, {
        ...options,
        onNotice: (line) => notices.push(line),
      });
      refused = start.ok
        ? await refusalOf([...args, ...named], io, route, start.runtime)
        : start.actionable.summary;
      if (start.ok && refused === undefined) {
        for (const line of notices) options.onNotice?.(line);
        return withLine(
          { ...start.runtime, reopened: true },
          sessionRouteKept(route, env, workspaceRoot),
        );
      }
    } catch (error) {
      refused = error instanceof Error ? error.message : String(error); // a key file that is refused (its mode, a link)
    }
    if (why === "") why = refused ?? "";
  }
  return why;
}

async function refusalOf(
  args: readonly string[],
  io: ChatCommandIo,
  route: SavedSessionRoute,
  started: ChatStartupRuntime,
): Promise<string | undefined> {
  const env = io.env ?? process.env;
  const payer = otherPayer(route, started.provider);
  if (payer !== undefined) return payer;
  const vendor = started.chatVendor ?? route.provider;
  const option = detectAllProviderOptions(env).find((entry) => entry.vendor === vendor);
  const remote = remoteChatRouteBlockReason({ env, ...(option !== undefined ? { option, address: optionAddress(option, env) } : {}) });
  if (remote !== undefined) return "OMEGA_LOCAL_ONLY is set, and it does not run on this computer";
  const policy = evaluateChatManagedLaunchPolicy({
    args,
    workspaceRoot: started.workspaceRoot,
    env,
    resolvedModel: started.model,
    started,
    resolvedVendor: vendor, // also for a provider of the person's own: the company's list of providers is about it, too
  });
  if (!policy.ok) return policy.reason;
  // The chat would not start with a cap on a model without a known price; it does on the default.
  const { budgetUsd } = parseMaxBudgetUsdFlag(args);
  const priced =
    budgetUsd === undefined
      ? undefined
      : checkHardBudgetRoutePricing({
          budgetUsd,
          providerId: started.activeProviderId,
          model: started.model,
          route: started.provider.route,
        });
  return priced?.ok === false ? "--max-budget-usd needs a model with a known price" : undefined;
}
