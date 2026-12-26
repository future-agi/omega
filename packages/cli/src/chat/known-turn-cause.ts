import {
  CLASSIFIED_TURN_FAILURE_HEADLINES,
  TOOL_CALLS_ON_FIX,
  decorateTurnError,
  isAuthError,
  isCountryRefusal,
  isEffortRefusedError,
  isNetworkError,
  toolsRefusal,
  withoutQuotedText,
} from "./auth-error-hint.js";
import { isContextWindowFullError } from "./context-window-full.js";
import type { AskedModel, RefusedModelAdvice } from "./refused-model-advice.js";
import { REPLIES_CUT_AGAIN, REPLIES_CUT_IN_CHAT, repliesCutCause } from "./replies-cut-short.js";

/**
 * The cause and the one next step of a failure Omega knows, for a chat without the full screen and for a one-shot, in the
 * full screen's own words; undefined for any other failure. The provider's text stays withheld. A refused model, a refused
 * credential and a chat that is too long have words of their own (refused-model-advice.ts, turn-output.ts).
 */
export function knownTurnCause(input: {
  readonly message: string;
  readonly asked: AskedModel | undefined;
  /** The endpoint's TLS certificate is not trusted here; the message alone says only "fetch failed". */
  readonly untrustedCertificate: boolean;
}): RefusedModelAdvice | undefined {
  const message = withoutQuotedText(input.message);
  if (input.untrustedCertificate) {
    const set = "Set NODE_EXTRA_CA_CERTS to the file of the CA that signed it, then";
    return {
      what: "The TLS certificate of the model's address is not trusted on this machine.",
      inChat: `${set} start omega again.`,
      again: `${set} run this command again.`,
    };
  }
  const cut = repliesCutCause(message);
  if (cut !== undefined)
    return { what: `${capital(cut)}.`, inChat: REPLIES_CUT_IN_CHAT, again: REPLIES_CUT_AGAIN };
  if (isCountryRefusal(message)) {
    return {
      what: "Google does not offer this where you are.",
      inChat: "Type /login to use another service.",
      again: "Run this command again with --backend and another service. `omega login` connects one.",
    };
  }
  if (isContextWindowFullError(message) || isAuthError(message)) return undefined;
  if (isEffortRefusedError(message)) {
    return {
      what: "This model doesn't take the reasoning effort that was set.",
      inChat: "Type /effort auto, or choose another model with /model.",
      again:
        "Run this command again without --effort (and without OMEGA_REASONING_EFFORT), or with another --model.",
    };
  }
  // Only `--image` and `--attach` lead here: a file named with @ stays out where the model does not take it.
  const kinds = /does not support required modalities: ([a-z_, ]+)/u.exec(message)?.[1] ?? "";
  if (/\bfile\b/u.test(kinds)) {
    return {
      what: "This model takes no PDF or other files, so the message was not sent.",
      inChat:
        "Ask again and name the file: Omega reads the text of a PDF or an Office file itself. Or choose a model that takes PDF files with /model, such as Claude.",
      again:
        "Run this command again without --attach and name the file in the question: Omega reads the text of a PDF or an Office file itself. Or use a model that takes PDF files, such as Claude.",
    };
  }
  if (/\bimage\b/u.test(kinds)) {
    return {
      what: "This model takes no pictures, so the message was not sent.",
      inChat: "Choose one that does with /model, or ask without the picture.",
      again: "Run this command again with a model that takes pictures, or without --image.",
    };
  }
  const tools = toolsRefusal(message);
  if (tools === "server") {
    const start = `S${TOOL_CALLS_ON_FIX.slice(1)}`;
    return {
      what: "The model server has tool calls turned off.",
      inChat: `${start}.`,
      again: `${start}, then run this command again.`,
    };
  }
  if (tools === "model") {
    const ollama = input.asked?.provider === "ollama";
    return {
      what: "This model can't use tools, and Omega works with them.",
      inChat: "Choose one that can with /model.",
      again: ollama
        ? "Download one that can (`ollama pull qwen3:4b`), then run this command again with --model qwen3:4b."
        : "Run this command again with a model that can use tools.",
    };
  }
  return undefined;
}

/** The same for a chat, which also names the failures that belong to the provider: a limit, an empty balance, an overload. */
export function knownChatTurnCause(
  input: Parameters<typeof knownTurnCause>[0],
): RefusedModelAdvice | undefined {
  const known = knownTurnCause(input);
  const message = withoutQuotedText(input.message);
  if (known !== undefined || isContextWindowFullError(message) || isAuthError(message))
    return known;
  // Whether the network or a server of this machine is down is not known here: `/retry` stays the next step.
  if (isNetworkError(message)) return undefined;
  const [headline = "", next = ""] = decorateTurnError(input.message).split("\n");
  if (!NAMED_IN_A_CHAT.has(headline)) return undefined;
  const cause = headline.replace(/^Message failed: /u, "");
  const inChat = next.replace(/^Fix: /u, "");
  return {
    what: capital(cause),
    inChat: capital(inChat),
    again: capital(inChat),
  };
}

const NAMED_IN_A_CHAT: ReadonlySet<string> = new Set([
  CLASSIFIED_TURN_FAILURE_HEADLINES.usage,
  CLASSIFIED_TURN_FAILURE_HEADLINES.quota,
  CLASSIFIED_TURN_FAILURE_HEADLINES.rate,
  CLASSIFIED_TURN_FAILURE_HEADLINES.temporary,
  CLASSIFIED_TURN_FAILURE_HEADLINES.safety,
  CLASSIFIED_TURN_FAILURE_HEADLINES.modelPrivacy,
  CLASSIFIED_TURN_FAILURE_HEADLINES.modelRequest,
]);

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
