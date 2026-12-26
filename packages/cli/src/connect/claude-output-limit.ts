// How long one answer of Claude may be when a person set a number for it: `--max-output-tokens` or OMEGA_MAX_OUTPUT_TOKENS,
// else `maxOutputTokens` of the model in models.json. Without a number Omega asks for 4,096 tokens, and for 32,000 of a
// model that thinks before it answers.
import type { AnthropicMessagesProvider } from "@omega/core";
import { findOverlayModel } from "./model-registry-overlay.js";

/** The most tokens each model writes in one answer: https://platform.claude.com/docs/en/models/overview, read on 25 December 2026. */
const MOST: Readonly<Record<number, readonly string[]>> = {
  32000: ["opus-4", "opus-4.1"],
  64000: ["sonnet-4", "sonnet-4.5", "opus-4.5", "haiku-4.5"],
  128000: [
    ...["opus-4.6", "opus-4.7", "opus-4.8", "sonnet-4.6"],
    ...["opus-5", "opus-5.5", "opus-5.6", "sonnet-5", "sonnet-5.5", "sonnet-5.6", "haiku-5.5"],
    ...["fable-5", "fable-5.1", "fable-5.2", "mythos-5", "mythos-5.1", "mythos-5.2"],
  ],
};
const MODEL = /(?:^|[./:])claude-(opus|sonnet|haiku|fable|mythos)-(\d)(?:[-.](\d))?(?!\d)/u;

let chatOption: number | undefined;

/** `--max-output-tokens` of this process's chat. The full screen builds its providers from the environment alone. */
export function setChatOutputOption(tokens: number | undefined): void {
  chatOption = tokens;
}

/** What the provider said a model writes at most, when it refused more. */
const told = new Map<string, number>();

function mostOutputTokens(model: string): number | undefined {
  const [, line, major, minor] = MODEL.exec(model) ?? [];
  const name = `${line}-${major}${minor === undefined || minor === "0" ? "" : `.${minor}`}`;
  const listed = Object.entries(MOST).find(([, models]) => models.includes(name));
  return told.get(model) ?? (listed === undefined ? undefined : Number(listed[0]));
}

export interface ClaudeOutputLimit {
  /** The number Omega goes by: the person's, or what the model writes at most when that is less. */
  readonly tokens: number;
  /** Set when the person's number was more than that. */
  readonly lowered: boolean;
}

/** The limit a person set for the answers of the Claude model `model`; undefined when nobody set one. */
export function claudeOutputLimit(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
): ClaudeOutputLimit | undefined {
  const option = chatOption ?? Number(env.OMEGA_MAX_OUTPUT_TOKENS?.trim() || Number.NaN);
  const inFile = (): number | undefined => findOverlayModel(model, "anthropic")?.maxOutputTokens;
  const set = Number.isSafeInteger(option) && option > 0 ? option : inFile();
  if (set === undefined) return undefined;
  const most = mostOutputTokens(model) ?? Number.POSITIVE_INFINITY;
  return { tokens: Math.min(set, most), lowered: set > most };
}

type AnthropicOptions = ConstructorParameters<typeof AnthropicMessagesProvider>[0];

/**
 * The person's limit as options of the provider. It only ever raises what the provider asks for by itself: its other calls,
 * such as the summary of a long chat, keep their room when the number is small. The chat's own turns carry the number.
 */
export function claudeOutputOptions(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: () => typeof fetch,
): Pick<AnthropicOptions, "maxTokens" | "fetch"> {
  const limit = claudeOutputLimit(model, env);
  if (limit === undefined || limit.tokens <= withoutNumber(model, undefined)) return {};
  return { maxTokens: limit.tokens, fetch: askingAgainWithLess(model, fetchImpl()) };
}

/** What Omega asks for without a number, by the `thinking` of the request (AnthropicMessagesProvider in the core). */
function withoutNumber(model: string, thinking: Thinking | undefined): number {
  if (thinking?.type === "enabled") return (thinking.budget_tokens ?? 0) + 8_192;
  const thinks = thinking !== undefined && thinking.type !== "disabled";
  if (!thinks && MODEL.exec(model)?.[2] !== "5") return 4_096; // Claude 5 thinks without being asked
  return Number(process.env.OMEGA_ANTHROPIC_ADAPTIVE_MAX_TOKENS) || 32_000;
}

interface Thinking {
  readonly type?: string;
  readonly budget_tokens?: number;
}

/** The most tokens of an answer, as Anthropic, Amazon Bedrock and servers of the person's own name it when they refuse more. */
const NAMED = [
  /\bmax_tokens: \d+ > (\d+), which is the maximum\b/u,
  /\bmodel limit of (\d+)/u,
  /\bmax_tokens\b.*(?:\[1, ?|\bat most )(\d{1,3}(?:,\d{3})+|\d+)/su,
];
/** A guard of such a server that turned the answer down: the model has written it, so the call was paid. */
const TURNED_DOWN = /guardrail|content.?filter|content.?polic|moderation|blocked/iu;

/**
 * When the provider refuses a call with the person's number, the call is made once more: with the most that the refusal names,
 * which later calls then ask for at once, else with what Omega asks for without a number. So nothing fails with a number that
 * went through without it, also behind a server that words its refusal in its own way. A refused call is not billed; one
 * whose answer a guard turned down is, and it is not made again.
 */
function askingAgainWithLess(model: string, fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const fields = (): { readonly max_tokens?: number; readonly thinking?: Thinking } =>
      typeof init?.body === "string" ? (JSON.parse(init.body) as object) : {};
    const askFor = (tokens: number) =>
      fetchImpl(input, { ...init, body: JSON.stringify({ ...fields(), max_tokens: tokens }) });
    const known = told.get(model);
    if (known !== undefined && (fields().max_tokens ?? 0) > known) return askFor(known);
    const response = await fetchImpl(input, init);
    if (response.status !== 400 && response.status !== 422) return response;
    const { max_tokens: asked = 0, thinking } = fields();
    const less = withoutNumber(model, thinking);
    if (asked <= less) return response;
    const refusal = await response.clone().text();
    if (TURNED_DOWN.test(refusal)) return response;
    const most = NAMED.map((words) => words.exec(refusal)?.[1]).find(Boolean);
    const named = Number(most?.replaceAll(",", ""));
    // No model writes fewer than 1,024: such a number counts something else, "at most 20 images" for example.
    if (!(named >= 1_024 && named < asked)) return askFor(less);
    told.set(model, named);
    return askFor(named);
  };
}
