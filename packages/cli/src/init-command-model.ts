import { describeModelRoute, VERTEX_CREDENTIAL_ENV_KEYS, type ModelRouteDescription } from "@omega/core";

/** Validate before any scaffold write; describe the factory's route without loading credentials. */
export function initModelEnvironment(model: string): readonly string[] {
  if (model === "echo") {
    // Keep the default scaffold byte-for-byte unchanged.
    return ["# Optional when using a non-echo model.", "OMEGA_MODEL_API_KEY=", "OMEGA_MODEL_BASE_URL=https://models.example/v1", "OMEGA_MODEL="];
  }
  if (!/^[^:\s]+:\S+$/u.test(model)) throw unsupportedModel(model);
  let route: ModelRouteDescription;
  try {
    // An empty environment prevents endpoint overrides or credentials on the init host from being read.
    route = describeModelRoute(model, { env: {} });
  } catch {
    throw unsupportedModel(model);
  }
  const groups = route.vendor === "vertex" ? [VERTEX_CREDENTIAL_ENV_KEYS] : route.requiredEnv;
  const unsupportedEnv = groups.flat().find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name));
  if (unsupportedEnv !== undefined) {
    throw unsupportedModel(model, `Its environment name ${JSON.stringify(unsupportedEnv)} is not a valid shell identifier for the generated export instructions. `);
  }
  const header = "# Export these variables before starting; .env.example is not loaded automatically.";
  if (route.vendor === "bedrock") {
    return [header, "# Set the region here or in your AWS profile.", "AWS_REGION=",
      "# Use a Bedrock API key or configure the AWS credential chain.", "AWS_BEARER_TOKEN_BEDROCK="];
  }
  if (route.vendor === "ollama") {
    return [header, "# Optional host override; omit to use the local Ollama default.", "OLLAMA_HOST=",
      "# Optional key for hosted Ollama.", "OLLAMA_API_KEY="];
  }
  return [header,
    ...(route.vendor === "vertex" ? ["# Service-account key file path; its project_id is used unless GOOGLE_CLOUD_PROJECT is set."] : []),
    ...groups.flatMap(([primary, ...aliases]) => primary === undefined ? [] : [
      ...(aliases.length === 0 ? [] : [`# Alternatively set ${aliases.join(" or ")}.`]),
      `${primary}=`
    ])
  ];
}

function unsupportedModel(model: string, reason = ""): Error {
  const spelled = reason === "" ? initModelSpelling(model) : undefined;
  return new Error(
    `omega init: unsupported --model ${JSON.stringify(model)}. ${spelled === undefined ? reason : `Did you mean --model ${spelled}? `}Use echo or a native vendor:model (for example openai:gpt-4o-mini). ` +
    "For a custom gateway, scaffold with --model echo, then configure gatewayModel with an explicit id, model, baseUrl and apiKey in quickstart.ts " +
    "and set omega.agent.json's model to that id. Nothing was written."
  );
}

/** The provider of a model id a person knows by its name alone. */
const MODEL_FAMILIES = [[/^(?:gpt-|chatgpt-|o\d)/u, "openai"], [/^claude-/u, "anthropic"], [/^gemini-/u, "google"]] as const;

/**
 * `gpt-4o-mini` and `openai/gpt-4o-mini` (as other tools write it) as init reads them, `openai:gpt-4o-mini`; undefined
 * where the provider is not clear or Omega has no route for it. Offered, not taken: the spelling goes into the project.
 */
function initModelSpelling(model: string): string | undefined {
  const slash = model.indexOf("/");
  const family = MODEL_FAMILIES.find(([name]) => name.test(model))?.[1];
  const spelled = slash > 0 ? `${model.slice(0, slash)}:${model.slice(slash + 1)}` : family === undefined ? undefined : `${family}:${model}`;
  if (spelled === undefined || !/^[a-z0-9-]+:[A-Za-z0-9._:/@-]+$/u.test(spelled)) return undefined;
  try {
    describeModelRoute(spelled, { env: {} });
    return spelled;
  } catch {
    return undefined;
  }
}
