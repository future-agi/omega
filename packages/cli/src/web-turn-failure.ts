import { isModelStreamInterruptedError } from "@omega/core";
import {
  isQuotaError,
  isStreamStallError,
  isTlsCertificateVerificationError,
} from "./chat/auth-error-hint.js";
import { cutForDisplay } from "./display-cut.js";
import { maskCaughtErrorText } from "./environment-variable-name.js";
import {
  keyRefusedSentence,
  modelKeyRefusalSentence,
  modelNetworkErrorSentence,
  vendorLabel,
  vendorReplyReason,
} from "./model-network-error.js";
import { ownField } from "./own-fields.js";

/** What a failed turn tells the page, and the HTTP status `POST /api/chat` answers it with. */
export interface WebTurnFailure {
  readonly status: number;
  readonly message: string;
}

/** The most characters of a failure the page and the traces show: enough for a reason, the fix and a link. */
const FAILURE_LIMIT = 600;

/** The provider's own message for an HTTP failure: `Model provider <id> failed: <status> <body>`. */
const PROVIDER_REPLY = /^Model provider \S+ failed: (\d{3}) ?([\s\S]*)$/u;

/** `error` and its causes, nearest first. */
function chainOf(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (
    let at = error;
    at !== undefined && at !== null && chain.length < 8 && !chain.includes(at);
  ) {
    chain.push(at);
    at = typeof at === "object" ? ownField(at, "cause") : undefined;
  }
  return chain;
}

/** The vendor's HTTP answer that failed the turn: its status and the reason in its body. */
function providerReply(
  chain: readonly unknown[],
): { readonly status: number; readonly body: string } | undefined {
  for (const entry of chain) {
    const match = entry instanceof Error ? PROVIDER_REPLY.exec(entry.message) : null;
    if (match !== null) return { status: Number(match[1]), body: match[2]! };
  }
  return undefined;
}

/**
 * Why a turn failed, in words the person at the page can act on: what the model endpoint did and which setting to
 * change. The status is always 500, whatever the endpoint answered: programs that call the route rely on it. An error
 * that did not come from a model call keeps its own text.
 */
export function webTurnFailure(
  error: unknown,
  { backend, env }: { readonly backend: string | undefined; readonly env: NodeJS.ProcessEnv },
): WebTurnFailure {
  return {
    status: 500,
    message: cutForDisplay(
      maskCaughtErrorText(error, reasonFor(error, backend, env)),
      FAILURE_LIMIT,
    ),
  };
}

function reasonFor(error: unknown, backend: string | undefined, env: NodeJS.ProcessEnv): string {
  const text = error instanceof Error ? error.message : String(error);
  const chain = chainOf(error);
  const gateway = backend === "gateway";
  const who = gateway ? "The model endpoint" : (vendorLabel(backend) ?? "The model provider");
  const again = "then start omega web again";
  const reply = providerReply(chain);
  if (reply !== undefined) {
    const { status } = reply;
    const reason = vendorReplyReason(reply.body);
    const said = reason === undefined ? String(status) : `${String(status)}: ${reason}`;
    if (status === 401 || status === 403) {
      const refused = gateway
        ? keyRefusedSentence(
            who,
            status,
            reason,
            `Set OMEGA_MODEL_API_KEY to a valid key, ${again}.`,
          )
        : chain
            .map((entry) => modelKeyRefusalSentence(entry, backend))
            .find((sentence) => sentence !== undefined);
      // A vendor whose key omega cannot name (a local server, a service account) gets its reason and no advice.
      return refused ?? `${who} refused the request (${said}).`;
    }
    if (status === 402 || isQuotaError(reply.body)) {
      return `${who} says the account has no credit or quota left (${said}). Add credit, or start omega web with another --backend.`;
    }
    if (status === 429)
      return `${who} is limiting how often it answers (${said}). Wait a minute, then send the message again.`;
    if (status === 404) {
      const check = gateway
        ? "Check that OMEGA_MODEL_BASE_URL is the address before /chat/completions, often ending in /v1, and that OMEGA_MODEL is a model it serves"
        : "Check the model id given with --model";
      return `${who} did not find the address or the model (${said}). ${check}, ${again}.`;
    }
    if (status === 503 || status === 529)
      return `${who} is overloaded or down (${said}). Wait a minute, then send the message again.`;
    if (status >= 500)
      return `${who} failed while it answered (${said}). Send the message again; if it keeps failing, the fault is on its side.`;
    return `${who} refused the request (${said}).`;
  }
  if (chain.some((entry) => isTlsCertificateVerificationError(entry))) {
    return `The TLS certificate of ${gateway ? "the model endpoint" : who} could not be verified. Set NODE_EXTRA_CA_CERTS to the file with its CA certificate, ${again}.`;
  }
  const setting = gateway ? " OMEGA_MODEL_BASE_URL sets the endpoint." : "";
  const unreachable = modelNetworkErrorSentence(error, env);
  if (unreachable !== undefined) return `${unreachable}${setting}`;
  if (text.startsWith("fetch failed"))
    return `Could not reach ${gateway ? "the model endpoint" : who}. Check its address and your network.${setting}`;
  if (isStreamStallError(text)) return text;
  if (chain.some((entry) => isModelStreamInterruptedError(entry))) {
    return `The connection to ${gateway ? "the model endpoint" : who} broke before the answer was complete. Send the message again.`;
  }
  return text;
}
