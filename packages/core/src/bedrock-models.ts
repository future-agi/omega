/**
 * bedrock-models.ts — the models an AWS account can call on Amazon Bedrock in one region.
 *
 * Two lists of the Bedrock control plane make one: `ListFoundationModels` for the models called by their own id, and
 * `ListInferenceProfiles` for those called through a cross-region or application inference profile. Each `id` is what goes
 * after `bedrock:` in a model string. The control plane has a host of its own (`bedrock.<region>…`): an endpoint for
 * `bedrock-runtime` does not serve it, so it is configured separately (`AWS_ENDPOINT_URL_BEDROCK`).
 */

import type { AwsCredentials } from "@omega/memory/backends";
import { awsServiceHost } from "./aws-credential-sources.js";
import {
  createAwsCredentialProvider,
  resolveAwsEndpoint,
  resolveAwsRegion,
  type AwsCredentialProvider,
  type AwsEnvironmentOptions,
} from "./aws-credentials.js";
import { signAwsRequest } from "./aws-sigv4.js";
import { ownField } from "./own-fields.js";
import { hostRegion, withoutTrailingSlashes } from "./path-segment.js";
import { redactSecretsInText } from "./secret-redaction.js";

/** Options of {@link listBedrockModels}: who asks, where, and for how long. */
export interface ListBedrockModelsOptions extends AwsEnvironmentOptions {
  /** The control-plane endpoint. When absent, `AWS_ENDPOINT_URL_BEDROCK`, `AWS_ENDPOINT_URL`, the profile's `endpoint_url`, then AWS's own host. */
  readonly endpoint?: string;
  /** Credentials to sign with. When absent, a Bedrock API key, then the AWS credential chain. */
  readonly credentials?: AwsCredentials | AwsCredentialProvider;
  /** A Bedrock API key. When absent and no `credentials` or `profile` is given, `AWS_BEARER_TOKEN_BEDROCK`. */
  readonly apiKey?: string;
  /** How long one request may take, in milliseconds. @default 30000 */
  readonly timeoutMs?: number;
  /** Stops the listing. */
  readonly signal?: AbortSignal;
}

/** One model, or one inference profile, that answers in text. */
export interface BedrockModelListing {
  /** What goes after `bedrock:`: a model id, an inference profile id, or the ARN of an application inference profile. */
  readonly id: string;
  readonly name: string;
  readonly kind: "model" | "inference-profile";
  /** The vendor as Bedrock names it (`Anthropic`, `Meta`), when it is known. */
  readonly vendor?: string;
  /** What the model reads, such as `text` and `image`, when it is known. */
  readonly input?: readonly string[];
  /** Bedrock has announced the end of this model. */
  readonly legacy?: true;
}

/** The models of an account and region. `incomplete` says which of the two lists did not come, and why. */
export interface BedrockModelList {
  readonly region: string;
  readonly models: readonly BedrockModelListing[];
  readonly incomplete?: string;
}

const PAGE = 1_000;
/** More pages than an account can have profiles; an endpoint that always names a next page ends here. */
const MAX_PAGES = 50;

/**
 * Lists the text models the account can call in the region. One list that fails (a policy may allow only the other) leaves
 * the other with `incomplete`; when both fail the first reason is thrown.
 */
export async function listBedrockModels(
  options: ListBedrockModelsOptions = {},
): Promise<BedrockModelList> {
  const found = ownField(options, "region") ?? (await resolveAwsRegion(options));
  if (found === undefined)
    throw new Error(
      "No AWS region: set AWS_REGION, pass region, or set region in the AWS profile.",
    );
  const region = hostRegion(found, "The Bedrock region");
  const configured =
    ownField(options, "endpoint") ?? (await resolveAwsEndpoint("bedrock", options));
  const base = withoutTrailingSlashes(configured ?? awsServiceHost("bedrock", region));
  const authorize = await authorizer(options, region);
  const get = (path: string): Promise<Record<string, unknown>> =>
    ask(options, `${base}${path}`, authorize);
  const [models, profiles] = await Promise.allSettled([
    get("/foundation-models").then((page) => rows(page, "modelSummaries")),
    allProfiles(get),
  ]);
  if (models.status === "rejected" && profiles.status === "rejected") throw models.reason;
  const summaries = models.status === "fulfilled" ? models.value : [];
  const failed =
    models.status === "rejected"
      ? models.reason
      : profiles.status === "rejected"
        ? profiles.reason
        : undefined;
  return {
    region,
    models: [
      ...foundationModels(summaries),
      ...inferenceProfiles(profiles.status === "fulfilled" ? profiles.value : [], summaries),
    ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    ...(failed !== undefined
      ? { incomplete: failed instanceof Error ? failed.message : String(failed) }
      : {}),
  };
}

async function allProfiles(
  get: (path: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  let next: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      maxResults: String(PAGE),
      ...(next !== undefined ? { nextToken: next } : {}),
    });
    const answer = await get(`/inference-profiles?${query.toString()}`);
    all.push(...rows(answer, "inferenceProfileSummaries"));
    const token = text(ownField(answer, "nextToken"));
    if (token === undefined || token === next) return all;
    next = token;
  }
  return all;
}

/** The models called by their own id: those that answer in text and take on-demand calls. */
function foundationModels(summaries: readonly Record<string, unknown>[]): BedrockModelListing[] {
  return summaries.flatMap((summary) => {
    const id = text(ownField(summary, "modelId"));
    if (
      id === undefined ||
      !answersInText(summary) ||
      !names(summary, "inferenceTypesSupported").includes("ON_DEMAND")
    )
      return [];
    return [
      {
        id,
        name: text(ownField(summary, "modelName")) ?? id,
        kind: "model" as const,
        ...factsOf(summary),
      },
    ];
  });
}

function inferenceProfiles(
  profiles: readonly Record<string, unknown>[],
  summaries: readonly Record<string, unknown>[],
): BedrockModelListing[] {
  const byId = new Map(summaries.map((summary) => [text(ownField(summary, "modelId")), summary]));
  return profiles.flatMap((profile) => {
    // An application profile is called by its ARN; its id alone names nothing outside the account.
    const id = text(
      ownField(
        profile,
        ownField(profile, "type") === "APPLICATION" ? "inferenceProfileArn" : "inferenceProfileId",
      ),
    );
    if (id === undefined || ownField(profile, "status") !== "ACTIVE") return [];
    const model = rows(profile, "models")
      .map((one) => byId.get(text(ownField(one, "modelArn"))?.split("/").at(-1)))
      .find((one) => one !== undefined);
    // A model that this region does not list is unknown, not unfit: only one known to answer in something else is left out.
    if (model !== undefined && !answersInText(model)) return [];
    return [
      {
        id,
        name: text(ownField(profile, "inferenceProfileName")) ?? id,
        kind: "inference-profile" as const,
        ...(model === undefined ? {} : factsOf(model)),
      },
    ];
  });
}

const answersInText = (summary: Record<string, unknown>): boolean =>
  names(summary, "outputModalities").includes("TEXT");

function factsOf(
  summary: Record<string, unknown>,
): Pick<BedrockModelListing, "vendor" | "input" | "legacy"> {
  const vendor = text(ownField(summary, "providerName")),
    input = names(summary, "inputModalities").map((name) => name.toLowerCase());
  const lifecycle = ownField(summary, "modelLifecycle");
  const legacy =
    typeof lifecycle === "object" &&
    lifecycle !== null &&
    ownField(lifecycle, "status") === "LEGACY";
  return {
    ...(vendor !== undefined ? { vendor } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(legacy ? { legacy: true as const } : {}),
  };
}

type Authorize = (url: string) => Promise<Record<string, string>>;

async function authorizer(options: ListBedrockModelsOptions, region: string): Promise<Authorize> {
  const { credentials } = options;
  const env = options.env ?? (typeof process !== "undefined" ? process.env : {});
  const bearer =
    ownField(options, "apiKey") ??
    (credentials === undefined && options.profile === undefined
      ? env.AWS_BEARER_TOKEN_BEDROCK
      : undefined);
  if (bearer !== undefined && bearer.trim() !== "")
    return async () => ({ accept: "application/json", authorization: `Bearer ${bearer.trim()}` });
  const provider =
    typeof credentials === "function"
      ? credentials
      : credentials !== undefined
        ? () => credentials
        : createAwsCredentialProvider({ ...options, region });
  await provider(); // what is wrong with the sign-in is said once, before any request
  return async (url) => {
    const headers = { accept: "application/json" };
    const signed = signAwsRequest(
      { method: "GET", url, headers },
      {
        credentials: await provider(),
        region,
        service: "bedrock",
        date: options.now?.() ?? new Date(),
        contentSha256Header: true,
      },
    );
    return { ...headers, ...signed.headers };
  };
}

async function ask(
  options: ListBedrockModelsOptions,
  url: string,
  authorize: Authorize,
): Promise<Record<string, unknown>> {
  const headers = await authorize(url),
    host = new URL(url).host;
  const limit = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      headers,
      redirect: "error",
      signal: options.signal === undefined ? limit : AbortSignal.any([options.signal, limit]),
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    throw new Error(
      `The Bedrock model list did not come from ${host}: ${limit.aborted ? "no answer in time" : "the request failed"}. An endpoint for bedrock-runtime does not serve it: ` +
        "in a network without internet access, name an endpoint for the service bedrock in AWS_ENDPOINT_URL_BEDROCK. A model still runs when its id is given.",
      { cause: error },
    );
  }
  if (!response.ok) {
    const type = (response.headers.get("x-amzn-errortype") ?? "").split(":")[0]!,
      said = text(ownField(await jsonOf(response), "message"));
    const allow =
      response.status === 403
        ? " It needs bedrock:ListFoundationModels and bedrock:ListInferenceProfiles."
        : "";
    throw new Error(
      `The Bedrock model list was refused by ${host}: ${response.status}${type === "" ? "" : ` ${type}`}${said === undefined ? "" : `: ${redactSecretsInText(said)}`}.${allow}`,
    );
  }
  return jsonOf(response);
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json().catch(() => undefined);
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function rows(from: Record<string, unknown>, field: string): Record<string, unknown>[] {
  const value = ownField(from, field);
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
    : [];
}

function names(from: Record<string, unknown>, field: string): string[] {
  const value = ownField(from, field);
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
