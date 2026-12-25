/**
 * What a person reads when a model provider answers with an error: the cause in one sentence and one next step, in
 * place of `Model provider <id> failed: <status> <the vendor's JSON>`. Used by `omega run`, `omega eval`, `omega workflow`,
 * `omega simulate` and `omega agents`. The kind comes from the HTTP status first; the vendor's words only split a
 * status that means several things. The text is made for printing: no error object and no stored record is changed, and the
 * whole old message is kept as `detail` (and is what `omega run --debug` prints).
 */
import { chatProviderCatalogEntryForBackend } from "./chat/provider-catalog.js";
import type { FailureEnvelope } from "./failure-envelope.js";
import { MODEL_KEY_REFUSED_DOCS, vendorLabel, vendorReplyReason } from "./model-network-error.js";
import { wordToCopy } from "./copy-line.js";

/** The stable codes of a model call that failed. A script may branch on them; a new kind gets a new code. */
export type ModelProviderFailureCode =
  | "MODEL_KEY_REFUSED"
  | "MODEL_NOT_FOUND"
  | "MODEL_NOT_ALLOWED"
  | "MODEL_WITHOUT_TOOLS"
  | "MODEL_OUT_OF_CREDIT"
  | "MODEL_QUOTA_REACHED"
  | "MODEL_RATE_LIMITED"
  | "MODEL_REQUEST_REFUSED"
  | "MODEL_PROVIDER_ERROR";

/** A {@link FailureEnvelope} with the whole message it was read from. The caller masks every text before printing it. */
export interface ModelProviderFailure extends FailureEnvelope {
  readonly code: ModelProviderFailureCode;
  readonly detail: string;
}

/** The provider's own message for an HTTP failure, with whatever a caller put in front of it: `Model provider <id> failed: <status> <body>`. */
const PROVIDER_FAILURE = /^Model provider (\S+) failed: (\d{3}) ([\s\S]*)$/u;

/** The same failure after a plain key sentence replaced its message (core's model-key-hint.ts). */
const REFUSED_SENTENCE = /^\S[^\n]{0,60} refused the key \(40[13][:)]/u;

/** Google answers a bad key with a 400: its native words, and those of its OpenAI-compatible address. */
const REFUSED_REPLY =
  /api key not valid|pass a valid api key|api key expired|invalid authorization header|API_KEY_INVALID/iu;

/** A model the account or this kind of address may not use, not one that is gone. */
const NOT_ALLOWED =
  /is not supported when using|unsupported_api_for_model|not accessible via|model_not_supported/iu;

const NO_TOOLS =
  /does not support tools|tool use is not supported|no endpoints found that support tool use/iu;

const GONE =
  /model_not_found|model[^.]{0,120}(?:not found|does not exist|no longer available|decommissioned|has been deprecated|is not a valid model)|not a valid model id/iu;

const NO_CREDIT =
  /insufficient_quota|insufficient[ _](?:credits?|balance|funds)|credit balance|out of credits?|payment required/iu;

const QUOTA = /quota|per day|per-day|daily|usage[ _]limit/iu;

/**
 * The failure `message` tells, or undefined when it is not a provider's HTTP failure (the caller prints it as before).
 *
 * @param message - The message of the error, or the one a run record kept.
 * @param backend - The `--backend` or `--provider` value, for a provider id that does not name its vendor.
 */
export function modelProviderFailure(
  message: string,
  backend?: string,
): ModelProviderFailure | undefined {
  const match = PROVIDER_FAILURE.exec(message);
  if (match === null) {
    return REFUSED_SENTENCE.test(message)
      ? {
          code: "MODEL_KEY_REFUSED",
          cause: message,
          next: "Set a valid key and run again.",
          detail: message,
        }
      : undefined;
  }
  const id = match[1]!,
    status = Number(match[2]),
    body = match[3]!;
  if (status < 400) return undefined;
  const { vendor, model, route } = nameParts(id, backend);
  const reason = vendorReplyReason(body);
  const said = `(${reason === undefined ? String(status) : `${status}: ${reason}`})`;
  const named = model === undefined ? "the model" : `the model "${model}"`;
  const list =
    route === undefined
      ? "`omega models` lists them"
      : `\`omega models --provider ${wordToCopy(route, "PROVIDER")}\` lists them`;
  const other = `Choose another model (${list}), then run again.`;
  const failure = (
    code: ModelProviderFailureCode,
    cause: string,
    next: string,
  ): ModelProviderFailure => ({ code, cause, next, detail: message });

  if (status === 401 || (status === 400 && REFUSED_REPLY.test(body))) {
    const variable = chatProviderCatalogEntryForBackend(route)?.apiKeyEnv;
    return failure(
      "MODEL_KEY_REFUSED",
      `${vendor} refused the key ${said}.`,
      `Set ${variable ?? "the provider's key"} to a valid key and run again. See ${MODEL_KEY_REFUSED_DOCS}.`,
    );
  }
  if (NO_TOOLS.test(body)) {
    return failure(
      "MODEL_WITHOUT_TOOLS",
      `${capital(named)} cannot use tools, and this agent has some ${said}.`,
      `Choose a model that supports tools (${list}), then run again.`,
    );
  }
  if (NOT_ALLOWED.test(body)) {
    return failure(
      "MODEL_NOT_ALLOWED",
      `${vendor} does not offer ${named} to this account or at this address ${said}.`,
      other,
    );
  }
  if (status === 404 || status === 410 || (status < 500 && status !== 429 && GONE.test(body))) {
    return route === "ollama" && model !== undefined
      ? failure(
          "MODEL_NOT_FOUND",
          `Ollama has no model "${model}" ${said}.`,
          `Download it with \`ollama pull ${wordToCopy(model, "MODEL")}\`, then run again.`,
        )
      : failure(
          "MODEL_NOT_FOUND",
          `${vendor} has no model ${model === undefined ? "with this name" : `"${model}"`}, or this key may not use it ${said}.`,
          other,
        );
  }
  if (status === 402 || NO_CREDIT.test(body)) {
    return failure(
      "MODEL_OUT_OF_CREDIT",
      `The ${vendor === GENERIC_VENDOR ? "provider" : vendor} account has no credit left ${said}.`,
      "Add credit at the provider, or run again with another provider.",
    );
  }
  if (status === 403) {
    return failure(
      "MODEL_KEY_REFUSED",
      `${vendor} refused the request ${said}.`,
      `Check that the key may use ${named}. See ${MODEL_KEY_REFUSED_DOCS}.`,
    );
  }
  if (status === 429) {
    return QUOTA.test(body)
      ? failure(
          "MODEL_QUOTA_REACHED",
          `The limit of the ${vendor === GENERIC_VENDOR ? "provider" : vendor} account for ${named} is reached ${said}.`,
          "Wait until the limit resets, raise it at the provider, or choose another model.",
        )
      : failure(
          "MODEL_RATE_LIMITED",
          `${vendor} is limiting requests right now ${said}.`,
          "Wait a minute, then run again.",
        );
  }
  if (status >= 500) {
    return failure(
      "MODEL_PROVIDER_ERROR",
      `${vendor} had an error of its own ${said}.`,
      "Wait a minute, then run again. If it stays, choose another model.",
    );
  }
  return failure("MODEL_REQUEST_REFUSED", `${vendor} did not accept the request ${said}.`, other);
}

/** `<cause> <next>`, the line a person reads. */
export function modelProviderFailureLine(failure: ModelProviderFailure): string {
  // A key sentence that core wrote ends with its own next step.
  return failure.cause === failure.detail ? failure.cause : `${failure.cause} ${failure.next}`;
}

/** {@link modelProviderFailureLine} of `message`, or `message` itself when it is no provider failure. */
export function plainModelFailure(message: string, backend?: string): string {
  const failure = modelProviderFailure(message, backend);
  return failure === undefined ? message : modelProviderFailureLine(failure);
}

/** `{ failure }` for the `--json` of a command that ran an agent: the first provider failure among `errors`, or nothing. */
export function failureField(errors: readonly string[]): {
  readonly failure?: { readonly [key: string]: string };
} {
  for (const error of errors) {
    const failure = modelProviderFailure(error);
    if (failure !== undefined)
      return {
        failure: {
          code: failure.code,
          cause: failure.cause,
          next: failure.next,
          detail: failure.detail,
        },
      };
  }
  return {};
}

const GENERIC_VENDOR = "The model provider";

/** The vendor's name, the model id and the catalog's name of the provider, read from `<vendor>:<model>` or from `backend`. */
function nameParts(
  id: string,
  backend: string | undefined,
): { vendor: string; model: string | undefined; route: string | undefined } {
  const colon = id.indexOf(":");
  const prefix = colon > 0 ? id.slice(0, colon) : undefined;
  const named = prefix !== undefined && vendorLabel(prefix) !== undefined ? prefix : undefined;
  const given = named ?? (vendorLabel(backend) !== undefined ? backend : undefined);
  const route = chatProviderCatalogEntryForBackend(given)?.backend;
  // An id with no known vendor is a name somebody chose (`omega-gateway`), not a model id.
  const model = named !== undefined ? id.slice(colon + 1) : given !== undefined ? id : undefined;
  return { vendor: vendorLabel(given) ?? GENERIC_VENDOR, model, route };
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
