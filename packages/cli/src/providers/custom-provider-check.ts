/**
 * `--live` and `--show-headers` of `omega provider check` for a provider of the person's own (`~/.omega/providers.json`,
 * `models.json`; custom-provider-refs.ts reads the reference). With `--live` a small request goes out through the
 * provider a chat turn uses, built by the same functions and with the same effort setting, so a parameter the endpoint
 * refuses here is one it refuses in a chat turn too. That provider may send it again in another form.
 */
import {
  collectModelStream,
  globalModelFetch,
  isResponsesPreferredModel,
  resolveOpenAIApiMode,
  secretValueSpellingsOf,
  sentCredentialValues,
  sentValueNamesRoute,
  streamModelResponse,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { resolveLaunchReasoningEffort } from "../chat/atif-trajectory.js";
import { providerTurnDiagnostic } from "../chat/auth-error-hint.js";
import { resolveCustomProviderBackend, type CustomProviderDef } from "../chat/custom-providers.js";
import { chatEffortProviderBindings, chatEffortRouteFor } from "../chat/model-effort-profile.js";
import { createChatReasoningEffortProvider } from "../chat/reasoning-effort-provider.js";
import { summaryOutputCap } from "../chat/summary-output-cap.js";
import { maskEchoedSpan } from "../environment-variable-name.js";
import {
  keyRefusedSentence,
  modelNetworkErrorSentence,
  vendorReplyReason,
} from "../model-network-error.js";
import {
  ModelPolicyRefusedError,
  requirePermittedProvider,
  resolvedModelRefusal,
} from "../model-policy.js";
import { localOnlyBlockReason, localOnlyEnabled } from "../local-only-rule.js";
import { refusedParameterLines } from "./provider-check-setting.js";

/** The most output tokens a request asks for. */
const OUTPUT_TOKENS = 256;
/** How long the check may take, however many requests it needs, and how much of a reply is read. */
const TIME_LIMIT_MS = 60_000;
const REPLY_LIMIT_BYTES = 1024 * 1024;

export interface CustomProviderCheckInput {
  readonly definition: CustomProviderDef;
  readonly model: string;
  /** The provider, its model, address and credential, as the first line of the answer names them. */
  readonly subject: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly timeLimitMs?: number;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}

/** Prints the headers of a chat turn's request and sends nothing. Gives the exit code. */
export async function showCustomProviderHeaders(input: CustomProviderCheckInput): Promise<number> {
  const { definition, model, env, write } = input;
  const wire = recordedNotSent();
  const opened = await openAsChat(input, wire);
  if (opened === undefined) return 1;
  const name = `${definition.id}/${model}`;
  for (const line of await headerLines(opened.provider, name, wire, definition.headers, env))
    write(maskEchoedSpan(line));
  return 0;
}

/** The provider as a chat opens it, with the fetch of `wire`; undefined when it cannot be used, after saying why. */
async function openAsChat(input: CustomProviderCheckInput, wire: RecordingFetch) {
  const { definition, model, env } = input;
  const resolution = await resolveCustomProviderBackend({
    vendor: definition.id,
    model,
    env,
    fetch: wire.fetch,
  });
  if (resolution.ok)
    return { resolution, provider: asChatSends(resolution.provider, definition.id, model, env) };
  input.warn(maskEchoedSpan(resolution.reason));
  return undefined;
}

/**
 * Whether local-only mode lets `omega provider check --live` ask `url`, by the rule every request follows. With the
 * setting on it also says which address is asked: the private network counts as local, so that may be another machine.
 */
export function mayCheckLive(
  url: unknown,
  env: NodeJS.ProcessEnv,
  warn: (line: string) => void,
): boolean {
  if (!localOnlyEnabled(env)) return true;
  const refusal = localOnlyBlockReason(String(url), "A live provider check", env);
  if (refusal !== undefined) {
    warn(`${refusal} Nothing was sent.`);
    return false;
  }
  warn(`Local-only mode is on (OMEGA_LOCAL_ONLY=1). Asking ${new URL(String(url)).origin}.`);
  return true;
}

/** Sends a small request and says what came back. Gives the exit code. */
export async function tryCustomProvider(input: CustomProviderCheckInput): Promise<number> {
  const { definition, model, subject, env, write, warn } = input;
  const name = `${definition.id}/${model}`;
  // Nothing leaves this computer until every check below has passed.
  let mayLeave = false;
  const base = input.fetch ?? globalModelFetch();
  const wire = recordingFetch((url, init) => (mayLeave ? base(url, init) : sendsNothing()));
  const opened = await openAsChat(input, wire);
  if (opened === undefined) return 1;
  const { resolution, provider } = opened;
  const refusal = resolvedModelRefusal(env, resolution, { backend: definition.id, model });
  if (refusal !== undefined) throw new ModelPolicyRefusedError(refusal);
  requirePermittedProvider(env, definition.id);
  if (!mayCheckLive(definition.baseUrl ?? "https://api.anthropic.com", env, warn)) return 1;
  const limit = input.timeLimitMs ?? TIME_LIMIT_MS;
  warn(
    `Sending a small request to ${name} (at most ${OUTPUT_TOKENS} output tokens). Your provider may charge for it.`,
  );
  mayLeave = true;
  const signal = AbortSignal.timeout(limit);
  let reply: ModelResponse | undefined;
  let failure: unknown;
  try {
    reply = await collectModelStream(
      streamModelResponse(provider, smallRequest(provider, signal)),
      { signal },
    );
  } catch (error) {
    failure = error;
  }
  // A model that declines the question ends a chat turn too, and not as an error.
  const declined = reply?.decline !== undefined;
  if (reply !== undefined && (declined || isAnswer(reply))) {
    const how = declined
      ? "answered a small request, but its model or a filter declined the question"
      : "answered a small request with one tool";
    write(
      maskEchoedSpan(
        `active  ${subject}  (${definition.id} ${how}: ${wire.last.status ?? "no status"})`,
      ),
    );
    return 0;
  }
  const outcome = describeFailure({
    definition,
    model,
    name,
    failure,
    empty: reply !== undefined,
    sent: wire.last,
    timedOut: signal.aborted,
    limit,
    env,
  });
  write(maskEchoedSpan(`${outcome.word}  ${subject}`));
  for (const line of outcome.lines) write(maskEchoedSpan(wire.hide(line)));
  return 1;
}

/** `--show-headers` for a provider of the registry: `provider` has to be built with the fetch of `wire`. */
export async function builtInHeaderLines(input: {
  readonly provider: ModelProvider;
  readonly wire: RecordingFetch;
  readonly vendor: string;
  readonly model: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<readonly string[]> {
  const { provider, wire, vendor, model, env } = input;
  const asChat = asChatSends(provider, vendor, model, env);
  const lines = await headerLines(asChat, `${vendor}/${model}`, wire, undefined, env);
  // `--model openai/<model>` sends what is listed. A chat with openai as its backend reaches an address of your own through the provider
  // your own endpoints use, and that one adds a header when it calls /responses (connect/backend.ts).
  const mode = resolveOpenAIApiMode(env);
  const responses = mode === "responses" || (mode === "auto" && isResponsesPreferredModel(model));
  return vendor === "openai" && env.OPENAI_BASE_URL?.trim() && responses
    ? [
        ...lines,
        "  session_id: [hidden], only in a chat with openai as its backend, by --backend or saved",
      ]
    : lines;
}

/** A fetch for {@link builtInHeaderLines}: it takes the request and sends nothing. */
export function recordedNotSent(): RecordingFetch {
  return recordingFetch(sendsNothing);
}

const sendsNothing = (): Promise<never> => Promise.reject(new Error("not sent"));

/** The headers of a chat turn's request, read from the request itself: every name, and no value that could be private. */
async function headerLines(
  provider: ModelProvider,
  name: string,
  wire: RecordingFetch,
  own: CustomProviderDef["headers"],
  env: NodeJS.ProcessEnv,
): Promise<readonly string[]> {
  await collectModelStream(
    streamModelResponse(provider, smallRequest(provider, AbortSignal.timeout(TIME_LIMIT_MS))),
  ).catch(() => undefined);
  const { headers, fields } = wire.last;
  // A sign-in that asks for a token before each request does not get to the model's own request here.
  if (!fields.includes("messages") && !fields.includes("input")) {
    return [`headers of ${name}: not known before a request is sent on this route`];
  }
  const typed = new Set(Object.keys(own ?? {}).map((header) => header.toLowerCase()));
  const unset = Object.entries(own ?? {}).flatMap(([header, value]) =>
    typeof value !== "string" && !env[value.env]
      ? [`  ${header.toLowerCase()}: not sent, ${value.env} is not set`]
      : [],
  );
  return [
    `headers of ${name} (values hidden):`,
    ...headers.map(
      ([header, value]) =>
        `  ${header}: ${PUBLIC_HEADERS.has(header) && !typed.has(header) ? value : "[hidden]"}`,
    ),
    ...unset,
  ];
}

/** `provider` as a new chat in line mode calls it: with the effort such a chat starts with. */
function asChatSends(
  provider: ModelProvider,
  vendor: string,
  model: string,
  env: NodeJS.ProcessEnv,
): ModelProvider {
  const launched = resolveLaunchReasoningEffort([], env)?.wire;
  return createChatReasoningEffortProvider(provider, {
    ...chatEffortProviderBindings({ effort: launched ?? "medium", fastMode: false }, () =>
      chatEffortRouteFor({ model, providerId: provider.id, vendor, env }),
    ),
    getModel: () => model,
    getProviderId: () => provider.id,
    getExplicitWireEffort: () => launched,
  });
}

/** The fields of a chat turn, each as small as it can be: one question, one tool, a cache key and a low output limit. */
function smallRequest(provider: ModelProvider, signal: AbortSignal): ModelRequest {
  return {
    agent: {
      id: "provider-check",
      name: "Provider check",
      model: provider.id,
      instructions: "Answer with one word.",
    },
    messages: [
      { role: "system", content: "Answer with one word." },
      { role: "user", content: "Say ok." },
    ],
    tools: [
      {
        name: "read_note",
        description: "Read the note. Not needed for this answer.",
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
        },
      },
    ],
    modalities: ["text"],
    ...summaryOutputCap(provider, OUTPUT_TOKENS),
    promptCache: { key: "omega-provider-check" },
    signal,
  };
}

/**
 * Whether a chat turn can go on with `reply`: it has text or a tool call. One that was cut at the token limit counts too,
 * since a reasoning model may use up this small limit before its first word.
 */
function isAnswer({ content, toolCalls, raw }: ModelResponse): boolean {
  const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
  if (parts.some((part) => part.type !== "text" || part.text.trim() !== "")) return true;
  if (toolCalls !== undefined && toolCalls.length > 0) return true;
  const ended = (raw ?? {}) as {
    readonly finishReasons?: readonly string[];
    readonly finishReason?: string;
    readonly stopReason?: string;
  };
  return [...(ended.finishReasons ?? []), ended.finishReason, ended.stopReason].some(
    (reason) => reason !== undefined && CUT_AT_THE_LIMIT.has(reason.toLowerCase()),
  );
}

/** How chat completions, Anthropic messages and responses say that a reply reached the token limit. */
const CUT_AT_THE_LIMIT: ReadonlySet<string> = new Set([
  "length",
  "max_tokens",
  "max_output_tokens",
]);

interface Exchange {
  /** Undefined until a request was made. */
  readonly host: string | undefined;
  readonly status: number | undefined;
  readonly headers: readonly (readonly [name: string, value: string])[];
  /** The names of the request's fields. */
  readonly fields: readonly string[];
  /** The reply when the endpoint refused the request, without the header values that were sent. */
  readonly refusal: string;
}

export interface RecordingFetch {
  readonly fetch: typeof fetch;
  readonly last: Exchange;
  /** `text` without the header values that were sent. */
  readonly hide: (text: string) => string;
}

/** `base` that follows no redirect, reads no more than the limit, and remembers the last exchange. */
function recordingFetch(base: typeof fetch): RecordingFetch {
  const secrets = new Set<string>();
  const state: { last: Exchange } = {
    last: { host: undefined, status: undefined, headers: [], fields: [], refusal: "" },
  };
  const hide = (text: string) =>
    [...secrets]
      .sort((a, b) => b.length - a.length)
      .reduce((shown, secret) => shown.split(secret).join("[redacted]"), text);
  const send = async (url: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const sent: (readonly [name: string, value: string])[] = [];
    new Headers(init?.headers).forEach((value, name) => sent.push([name, value]));
    for (const [name, value] of sent)
      if (!PUBLIC_HEADERS.has(name))
        for (const part of privateParts(name, value))
          for (const form of secretValueSpellingsOf(part)) secrets.add(form);
    state.last = {
      host: new URL(url instanceof Request ? url.url : String(url)).host,
      status: undefined,
      headers: sent,
      fields: fieldNames(init?.body),
      refusal: "",
    };
    const response = await base(url, { ...init, redirect: "manual" });
    const body = response.body?.pipeThrough(upTo(REPLY_LIMIT_BYTES)) ?? null;
    if (response.ok) {
      state.last = { ...state.last, status: response.status };
      return new Response(body, { status: response.status, headers: response.headers });
    }
    const refusal = await new Response(body).text().catch(() => "");
    state.last = {
      ...state.last,
      status: response.status,
      refusal: withoutPrivateParts(refusal, hide),
    };
    const headers = new Headers(response.headers);
    // Without its address nothing above this can follow a redirect.
    headers.delete("location");
    return new Response(refusal, { status: response.status, headers });
  };
  return {
    fetch: send as typeof fetch,
    get last() {
      return state.last;
    },
    hide,
  };
}

/**
 * What of a header value an endpoint may repeat: all of it, what follows its first word (`Basic`, `Token` and the like),
 * the login that a `Basic` value encodes, each longer word, and the parts that a chat hides too. What follows a colon can
 * be the secret of an `id:secret` pair, so here a short one or a plain word counts as well. Of a route, such as
 * `openai:gpt-4.1-mini` in `x-model`, only the whole value, as in a chat.
 */
function privateParts(header: string, value: string): readonly string[] {
  const credential = value.replace(/^\S+\s+/u, "");
  const login = /^Basic\s/iu.test(value) ? Buffer.from(credential, "base64").toString() : "";
  const words = value.split(/[\s;,"]+|[\w-]+=(?=[^=\s])/u);
  const whole = [value, credential, login];
  const pairs = sentValueNamesRoute(header, value.trim()) ? [] : [...whole, ...words];
  const afterColon = pairs.flatMap((part) =>
    part.includes(":")
      ? [part.slice(part.indexOf(":") + 1), part.slice(part.lastIndexOf(":") + 1)]
      : [],
  );
  const long = [...words, ...pairs.flatMap((part) => part.split(":"))].filter(
    (part) => part.length >= 8,
  );
  return [...whole, ...afterColon, ...long, ...sentCredentialValues(header, value)]
    .map((part) => part.trim())
    .filter((part) => part.length >= 4);
}

/** The reply with its texts hidden one by one, so that JSON escapes in them do not keep a value from being found. */
function withoutPrivateParts(reply: string, hide: (text: string) => string): string {
  try {
    return JSON.stringify(JSON.parse(reply), (_name, value: unknown) =>
      typeof value === "string" ? hide(value) : value,
    );
  } catch {
    return hide(reply);
  }
}

function fieldNames(body: unknown): readonly string[] {
  try {
    return Object.keys(JSON.parse(String(body)) as object);
  } catch {
    return [];
  }
}

/** Headers whose value Omega sets itself and that say nothing about the person. */
const PUBLIC_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "anthropic-version",
  "content-type",
]);

function upTo(limit: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > limit) controller.error(new Error(`the reply is longer than ${limit} bytes`));
      else controller.enqueue(chunk);
    },
  });
}

function describeFailure(input: {
  readonly definition: CustomProviderDef;
  readonly model: string;
  readonly name: string;
  readonly failure: unknown;
  /** The reply was complete, but without anything a chat turn could show or do. */
  readonly empty: boolean;
  readonly sent: Exchange;
  readonly timedOut: boolean;
  readonly limit: number;
  readonly env: NodeJS.ProcessEnv;
}): { readonly word: "refused" | "unreachable" | "failed"; readonly lines: readonly string[] } {
  const { definition, name, sent } = input;
  const { status } = sent;
  if (sent.host === undefined && !input.timedOut) {
    return {
      word: "failed",
      lines: [
        "Nothing was sent: the request could not be made. Check the key and the headers of this provider for a line break or a character a header cannot hold.",
      ],
    };
  }
  const label = definition.label;
  if (input.timedOut || status === undefined) {
    const sentence = input.timedOut
      ? `${label} did not finish its answer in ${input.limit / 1000} s, so the check stopped.`
      : (modelNetworkErrorSentence(input.failure, input.env) ??
        `Could not reach ${sent.host ?? label}. Check the address and your network, then run again.`);
    const cause = input.timedOut ? "timeout" : "network";
    return {
      word: "unreachable",
      lines: [
        sentence,
        `Diagnosis: route=${name} · status=${status === undefined ? "no answer" : `HTTP ${status}`} · cause=${cause} · next=check the base URL and that the server runs`,
      ],
    };
  }
  const diagnosis = providerTurnDiagnostic(
    Object.assign(new Error(sent.refusal), { status, route: name }),
  );
  const lines = diagnosis === undefined ? [] : [diagnosis];
  const reason = vendorReplyReason(sent.refusal);
  if (status === 401 || status === 403) {
    const fix =
      definition.apiKeyEnv !== ""
        ? `Set ${definition.apiKeyEnv} to a valid key and run again.`
        : definition.keyless === true
          ? "This provider is set up without a key; give it one if the server asks for it."
          : "Save a valid key for it, then check again.";
    return { word: "refused", lines: [keyRefusedSentence(label, status, reason, fix), ...lines] };
  }
  if (status >= 300 && status < 400 && status !== 304) {
    return {
      word: "failed",
      lines: [
        `${label} answered with a redirect (${status}), which the check does not follow. Set the base URL to the address it leads to.`,
        ...lines,
      ],
    };
  }
  if (status >= 200 && status < 300) {
    return {
      word: "failed",
      lines: [
        input.empty
          ? `${label} answered ${status}, but with an empty reply: no text and no tool call. A chat turn fails on such a reply. Check the model name and the log of the server.`
          : input.failure instanceof Error && input.failure.message.includes("content_filter")
            ? `${label} answered ${status}, but a filter stopped the reply. A chat turn fails on such a reply. Check the filter settings of the server.`
            : `${label} answered ${status}, but not with a complete model reply. Check that the base URL is its API address (many end in /v1).`,
        ...lines,
      ],
    };
  }
  const setting =
    status === 400 || status === 422
      ? refusedParameterLines({
          definition,
          model: input.model,
          reply: sent.refusal,
          sent: sent.fields,
          env: input.env,
        })
      : [];
  return {
    word: "failed",
    lines: [
      `${label} answered ${status}${reason === undefined ? "" : `: ${reason}`}.`,
      ...lines,
      ...setting,
    ],
  };
}
