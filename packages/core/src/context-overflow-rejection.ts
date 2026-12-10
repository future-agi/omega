import { modelErrorHttpStatus } from "./model-retry.js";

/**
 * A model provider's refusal of a request that is longer than the model's context window, read back as numbers.
 *
 * The context-overflow guard (context-overflow-guard.ts) keeps requests inside a window it knows. A route that
 * declares no `limits` gives it none, but a provider that refuses a request for its length usually states the window
 * in the refusal. On a LAB rollout (2026-10-19, GLM-5 on Vertex AI model-as-a-service, a route that declares no
 * limits) a lean audit phase grew to 202,687 input tokens, and the next request was refused with "The input (202767
 * tokens) is longer than the model's context length (202752 tokens)." The phase failed with its edits unrendered.
 *
 * Each pattern below is a provider refusal format stating a concrete window. One that names no number teaches
 * nothing: the guard does not guess a window, and the request fails as it did before.
 */
export interface ContextOverflowRejection {
  /** The model's context window in tokens, as the provider states it. */
  readonly limitTokens: number;
  /** The refused request's input tokens, when the provider states them. */
  readonly inputTokens?: number;
}

interface RejectionPattern {
  readonly test: RegExp;
  /** The capture group holding the window. */
  readonly limit: number;
  /** The capture group holding the refused request's input tokens, when the refusal states them. */
  readonly input?: number;
}

const NUM = "(\\d[\\d,]*)";

const PATTERNS: readonly RejectionPattern[] = [
  // SGLang, as Vertex AI model-as-a-service serves GLM-5 (the LAB run above, metrics.json of the failed phase):
  // "The input (202767 tokens) is longer than the model's context length (202752 tokens)."
  { test: new RegExp(`The input \\(${NUM} tokens\\) is longer than the model's context length \\(${NUM} tokens\\)`), input: 1, limit: 2 },
  // Anthropic (docs/public-docs/help/troubleshooting/model-provider-errors.md):
  // "prompt is too long: 215402 tokens > 200000 maximum"
  { test: new RegExp(`prompt is too long: ${NUM} tokens > ${NUM} maximum`, "i"), input: 1, limit: 2 },
  // Anthropic input + max_tokens variant:
  // "input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000"
  { test: new RegExp(`exceed context limit:\\s*${NUM}\\s*\\+\\s*\\d[\\d,]*\\s*>\\s*${NUM}`, "i"), input: 1, limit: 2 },
  // OpenAI / DeepSeek / vLLM / OpenRouter with explicit message token count:
  // "This model's maximum context length is 131072 tokens. However, you requested 135420 tokens (130000 in the messages, 5420 in the completion)."
  { test: new RegExp(`maximum context length is ${NUM} tokens\\.?[^\\n]*?\\(${NUM} in the messages`, "i"), limit: 1, input: 2 },
  // OpenAI / DeepSeek / vLLM / Azure with total requested / messages token count:
  // "This model's maximum context length is 131072 tokens. However, your messages resulted in 135420 tokens."
  // "This model's maximum context length is 131072 tokens and your request has 129500 input tokens"
  { test: new RegExp(`maximum context length is ${NUM} tokens(?:\\.|\\s+and\\b)[^\\n]*?(?:you requested|resulted in|request has|received|got)\\s+${NUM}\\s+(?:input\\s+)?tokens`, "i"), limit: 1, input: 2 },
  // OpenAI `context_length_exceeded` (same page): "This model's maximum context length is 128000 tokens."
  { test: new RegExp(`maximum context length is ${NUM} tokens`, "i"), limit: 1 },
  // Gemini / Vertex AI:
  // "The input token count (1050000) exceeds the maximum number of tokens allowed (1048576)."
  { test: new RegExp(`input token count \\(${NUM}\\) exceeds (?:the )?maximum(?: number of tokens allowed)? \\(${NUM}\\)`, "i"), input: 1, limit: 2 },
  // Generic provider phrasings stating input + context limit:
  // "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 131072. Given: 130000 `inputs` tokens"
  { test: new RegExp(`must be <=\\s*${NUM}\\.\\s*Given:\\s*${NUM}\\s+` + "`?inputs`?\\s+tokens", "i"), limit: 1, input: 2 },
  // "request (140000 tokens) exceeds the maximum context length of 131072 tokens"
  { test: new RegExp(`\\(${NUM} tokens\\) exceeds (?:the )?(?:model's )?(?:maximum |available )?context (?:length|window|size) (?:of )?${NUM}`, "i"), input: 1, limit: 2 },
  // "exceeds the maximum context length of 131072 tokens" / "context window of 131072 tokens"
  { test: new RegExp(`exceeds (?:the )?(?:model's )?(?:maximum |available )?context (?:length|window|size) (?:of )?${NUM}(?:\\s+tokens)?`, "i"), limit: 1 }
];

function parseTokenCount(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw.replace(/,/g, ""));
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function safeDataProperty(value: object, key: string): unknown {
  let holder: object | null = value;
  for (let depth = 0; holder !== null && depth < 32; depth += 1) {
    const desc = Object.getOwnPropertyDescriptor(holder, key);
    if (desc !== undefined) return Object.hasOwn(desc, "value") ? desc.value : undefined;
    holder = Object.getPrototypeOf(holder);
  }
  return undefined;
}

function errorMessages(error: unknown): string[] {
  const out: string[] = [];
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth += 1) {
    if (typeof cur === "string") {
      out.push(cur);
      break;
    }
    if (cur instanceof Error) {
      const msg = safeDataProperty(cur, "message");
      if (typeof msg === "string") out.push(msg);
      cur = safeDataProperty(cur, "cause");
      continue;
    }
    break;
  }
  return out;
}

/** The window a refusal states, or undefined when `error` is not a context-length refusal that names one. */
export function contextOverflowRejection(error: unknown): ContextOverflowRejection | undefined {
  for (const message of errorMessages(error)) {
    for (const pattern of PATTERNS) {
      const match = pattern.test.exec(message);
      if (match === null) continue;
      // Rate-limit / TPM 429 errors can mention token limits; never mistake them for a model's context window.
      if (modelErrorHttpStatus(error) === 429) return undefined;
      const limitTokens = parseTokenCount(match[pattern.limit]);
      if (limitTokens === undefined) return undefined;
      const inputTokens = pattern.input !== undefined ? parseTokenCount(match[pattern.input]) : undefined;
      return {
        limitTokens,
        ...(inputTokens !== undefined ? { inputTokens } : {})
      };
    }
  }
  return undefined;
}
