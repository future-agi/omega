// What the prompt writes refuse. A text is refused when core names a token shape in it (`secretValueShape`: a provider prefix plus a
// bounded body, so prose that mentions a prefix passes), when core's skill-body secret patterns match, or, on a route, when it
// holds a secret value the server knows. A refusal names the shape class and its fixed prefix, never the matched text.

import { containsSecretPattern, secretValueShape, type SecretShapeClass } from "@omega/core";
import { StudioProtocolError, type StudioPromptVersionRequest } from "@omega/studio-protocol";

/** How each shape class reads in a refusal: what it is, and the fixed prefix (or marker) that names it. Typed over every class core names. */
const SHAPES: Readonly<Record<SecretShapeClass, { readonly what: string; readonly prefix: string }>> = {
  "private-key": { what: "a private key", prefix: "-----BEGIN PRIVATE KEY-----" },
  "openai-key": { what: "an OpenAI API key", prefix: "sk-" },
  "anthropic-key": { what: "an Anthropic API key", prefix: "sk-ant-" },
  "github-token": { what: "a GitHub token", prefix: "ghp_" },
  "stripe-key": { what: "a Stripe key", prefix: "sk_live_" },
  "aws-access-key-id": { what: "an AWS access key id", prefix: "AKIA" },
  "huggingface-token": { what: "a Hugging Face token", prefix: "hf_" },
  "slack-token": { what: "a Slack token", prefix: "xoxb-" },
  "google-api-key": { what: "a Google API key", prefix: "AIza… or AQ." },
  "groq-key": { what: "a Groq API key", prefix: "gsk_" },
  "xai-key": { what: "an xAI API key", prefix: "xai-" },
  "fireworks-key": { what: "a Fireworks API key", prefix: "fw_" },
  "together-key": { what: "a Together API key", prefix: "tgp_v1_" },
  "bedrock-key": { what: "a Bedrock API key", prefix: "ABSK" },
  "tavily-key": { what: "a Tavily API key", prefix: "tvly-" },
  "pinecone-key": { what: "a Pinecone API key", prefix: "pcsk_" },
  "e2b-key": { what: "an E2B API key", prefix: "e2b_" },
  "daytona-key": { what: "a Daytona API key", prefix: "dtn_" },
  "json-web-token": { what: "a JSON Web Token", prefix: "eyJ" }
};

/** Whether `text` is refused by shape alone (core's token shapes or skill-body secret patterns), without the server's own secret values. */
export function refusedShape(text: string): SecretShapeClass | "secret" | undefined {
  return secretValueShape(text) ?? (containsSecretPattern(text) ? "secret" : undefined);
}

/** The 422 for a secret in `field`: with a shape class, a message naming the class and its fixed prefix; without, the generic one. */
export function secretInPrompt(field: string, shape: SecretShapeClass | "secret"): StudioProtocolError {
  if (shape === "secret") return new StudioProtocolError("secret_in_prompt", `The ${field} contains a secret; remove it and push again. Nothing was written.`, 422, { field });
  const { what, prefix } = SHAPES[shape];
  return new StudioProtocolError("secret_in_prompt", `The ${field} contains what looks like ${what} (${prefix}…); remove it and push again. Nothing was written.`, 422, { field, shape });
}

type Found = SecretShapeClass | "secret" | undefined;

/**
 * The first field of a push that holds a secret, and its shape class: a token shape, a skill-body secret pattern, or (with `known`) a
 * secret value the server knows. Walks the prompt id and every text a version carries, including metadata and default-value keys.
 */
export function findSecret(promptId: string, request: StudioPromptVersionRequest, known?: (text: string) => boolean): { readonly field: string; readonly shape: SecretShapeClass | "secret" } | undefined {
  const secret = (text: string): Found => refusedShape(text) ?? (known?.(text) === true ? "secret" : undefined);
  const first = (found: readonly Found[]): Found => found.find((one) => one !== undefined);
  const hit = (value: unknown): Found => {
    if (typeof value === "string") return secret(value);
    if (Array.isArray(value)) return first(value.map(hit));
    if (typeof value === "object" && value !== null) return first(Object.entries(value).map(([key, item]) => secret(key) ?? hit(item)));
    return undefined;
  };
  const checks: ReadonlyArray<readonly [string, () => Found]> = [
    ["promptId", () => secret(promptId)],
    ["template", () => secret(request.template)],
    ["name", () => secret(request.name)],
    ["label", () => request.label === undefined ? undefined : secret(request.label)],
    ["model", () => request.model === undefined ? undefined : secret(request.model)],
    ["variables", () => first(request.variables.flatMap((variable) => [variable.description === undefined ? undefined : secret(variable.description), hit(variable.defaultValue), secret(variable.name)]))],
    ["tags", () => first((request.tags ?? []).map(secret))],
    ["metadata", () => hit(request.metadata)]
  ];
  for (const [field, check] of checks) {
    const shape = check();
    if (shape !== undefined) return { field, shape };
  }
  return undefined;
}
