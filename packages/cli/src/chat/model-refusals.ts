/**
 * How a provider says that this account can not use the model it was asked for, as the provider's own page prints it
 * (read 2026-12-23). A wrong key (401), a limit (429), an empty balance (402) or any other bad request is not in the list.
 */
export const MODEL_REFUSALS: readonly (readonly [status: number, body: RegExp])[] = [
  // platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements
  [400, /must have data retention enabled/],
  // OpenAI for a ChatGPT sign-in whose plan or workspace does not have the model: github.com/openai/codex/issues/14190.
  [400, /model is not supported when using Codex with a ChatGPT account/],
  // The same page and platform.claude.com/docs/en/api/errors: not_found_error. OpenAI, developers.openai.com/api/docs/guides/error-codes,
  // and Qwen, alibabacloud.com/help/en/model-studio/error-code: model_not_found. Poe, creator.poe.com/docs/external-applications/openai-compatible-api: not_found_error.
  [404, /"(?:code|type)"\s*:\s*"(?:model_not_found|ModelNotFound|not_found_error)"/],
  // Qwen, the same page: the workspace of the key may not call the model.
  [403, /Model\.AccessDenied|Model access denied/],
  // GitHub Copilot for a model that the account does not have, and for one that answers at another address only:
  // github.com/github/copilot-cli/issues/1637.
  [400, /"code"\s*:\s*"(?:model_not_supported|unsupported_api_for_model)"/],
  // OpenAI for a project that may not use the model: community.openai.com/t/989589 and /t/1371814. Its other 403s have another code.
  [403, /"code"\s*:\s*"model_not_found"/],
  // docs.z.ai/api-reference/api-code: Unknown Model.
  [400, /"code"\s*:\s*"?1211\b/],
  // Google: the free plan does not have the model (usage-limit-error.ts, `isNotInPlan`).
  [429, /\bquota\b[^]{0,600}?\blimit: 0\b(?!\.\d)/iu],
  // openrouter.ai/docs/api/reference/errors-and-debugging: `error.code` is the HTTP status, and 404 is "The requested resource
  // (model, file, etc.) does not exist". A chat request names no resource but the model.
  [404, /"code"\s*:\s*404\b/],
];

/** More of them, that only change what the failure says: a default refused this way is not replaced by the one before it. */
const NAMED_MODEL_REFUSALS: typeof MODEL_REFUSALS = [
  // platform.kimi.ai/docs/api/list-models: "the model does not exist or your account does not have access to it".
  [404, /"type"\s*:\s*"resource_not_found_error"/],
  // docs.mistral.ai/resources/error-glossary: code 1500, "Invalid model: <name>".
  [400, /"type"\s*:\s*"invalid_model"/],
  // Groq for a model it has ended: console.groq.com/docs/deprecations.
  [400, /"code"\s*:\s*"model_decommissioned"/],
  // NVIDIA for a model that this account may not call: forums.developer.nvidia.com/t/375613. The words name the account, so they are never shown.
  [404, /"detail"\s*:\s*"Function '[^']*': Not found for account\b/],
  // NVIDIA for a model it has ended: "The model '<name>' has reached its end of life on <date>".
  [410, /\bmodel\b.{0,200}\breached its end of life\b/isu],
  // Together: docs.together.ai/docs/error-codes, "Unable to access model <name>".
  [404, /"code"\s*:\s*"model_not_available"/],
  // A server of one's own, such as vLLM, Ollama or LM Studio, and xAI, in their own words.
  [404, /\bmodel\b.{0,200}\b(?:not found|does not exist)\b/isu],
];

/** What NVIDIA answers for a model name it does not know. A wrong address gets the same, so it counts only at NVIDIA's own. */
export const saysNvidiaHasNoPage = (message: string): boolean =>
  /\bfailed: 404 (?:404 )?page not found\s*$/u.test(message);

/**
 * Whether a failed call says that the model does not exist, or that this account may not use it. A wrong address answers
 * 404 as well, but does not speak of a model.
 */
export function namesModelRefusal(message: string): boolean {
  const failed = /(?:^|\bfailed: )([45]\d\d)\b(.*)$/su.exec(message);
  if (failed === null) return false;
  const status = Number(failed[1]);
  const body = withoutQuotedText(failed[2] ?? "");
  if (modelRequestRefusal(body) !== undefined) return false; // the model exists, and can not take this request
  if (status === 404 && !/model|\bno endpoints found for\b|\bnot found for account\b/iu.test(body))
    return false;
  return [...MODEL_REFUSALS, ...NAMED_MODEL_REFUSALS].some(
    ([code, words]) => code === status && words.test(body),
  );
}

import { withoutQuotedText } from "./auth-error-hint.js";
import { modelRequestRefusal } from "./model-request-refusal.js";
