import { REDACTED_PLACEHOLDER, VERTEX_CREDENTIAL_ENV_KEYS } from "@omega/core";
import { failureEnvelopeJson, failureEnvelopeText, type FailureEnvelope } from "./failure-envelope.js";
import { vendorReplyReason } from "./model-network-error.js";

/** The code of a Vertex AI model call that refused the access token minted from the service-account key. */
export const VERTEX_AUTH_REFUSED_CODE = "VERTEX_AUTH_REFUSED";

/** The exit code of `omega run` that ends with {@link VERTEX_AUTH_REFUSED_CODE}. */
export const VERTEX_AUTH_REFUSED_EXIT_CODE = 1;

/** The provider's message for a Vertex Gemini failure, from the call's status or from an error chunk in the stream. */
const VERTEX_FAILURE = /^Model provider vertex:\S+ failed: (400|401) ([\s\S]*)$/u;

/** Words of a 400 about the credential, not about the request. */
const CREDENTIAL_WORDS = /\b(?:token|bearer|credentials?|authenticat\w*|oauth|unauthenticated)\b/iu;

/**
 * The envelope for a `vertex:` model call that Vertex AI answered with a 401, or with a 400 about the credential (its
 * reply quotes a value Omega masked, has the status UNAUTHENTICATED, or names the token): the cause with Google's reason
 * (masked and shortened by {@link vendorReplyReason}), and the gcloud commands that check the key. `undefined` for any
 * other error. The caller masks both lines before it prints them.
 *
 * @param error - The value the run threw.
 * @param env - The environment, read for the name of the first set Vertex credential variable (not its value).
 */
export function vertexAuthRefusal(error: unknown, env: NodeJS.ProcessEnv): FailureEnvelope | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as { status?: unknown }).status;
  const match = VERTEX_FAILURE.exec(error.message);
  if (match === null || Number(match[1]) !== status) return undefined;
  const body = match[2]!;
  const reason = vendorReplyReason(body);
  if (status === 400 && !aboutTheCredential(body, reason)) return undefined;
  const variable = VERTEX_CREDENTIAL_ENV_KEYS.find((name) => (env[name] ?? "").trim() !== "") ?? VERTEX_CREDENTIAL_ENV_KEYS[0];
  return {
    code: VERTEX_AUTH_REFUSED_CODE,
    cause: `Vertex AI refused the access token from the service-account key (${reason === undefined ? String(status) : `${status}: ${reason}`}).`,
    next:
      "Run `gcloud auth login` and `gcloud iam service-accounts keys list --iam-account <client_email>`, " +
      `with the client_email in the key file that ${variable} names; if the key is not listed, create one with \`gcloud iam service-accounts keys create\`.`
  };
}

function aboutTheCredential(body: string, reason: string | undefined): boolean {
  if (body.includes(REDACTED_PLACEHOLDER)) return true;
  if (/"status"\s*:\s*"UNAUTHENTICATED"/u.test(body)) return true;
  return reason !== undefined && CREDENTIAL_WORDS.test(reason);
}

/** What `omega run` prints for a {@link vertexAuthRefusal}, before masking: the JSON line, the two human lines and the exit code. */
export interface VertexAuthRefusalOutput {
  readonly envelope: FailureEnvelope;
  /** `{ code, cause, next }` for standard output, under `--json` only. */
  readonly stdout?: string;
  /** The cause, then `Next: <next>`, for standard error. */
  readonly stderr: string;
  readonly exitCode: typeof VERTEX_AUTH_REFUSED_EXIT_CODE;
}

/** {@link vertexAuthRefusal} as `omega run` prints it, or `undefined` for any other error. The caller masks each text. */
export function vertexAuthRefusalOutput(error: unknown, env: NodeJS.ProcessEnv, json: boolean): VertexAuthRefusalOutput | undefined {
  const envelope = vertexAuthRefusal(error, env);
  if (envelope === undefined) return undefined;
  return { envelope, ...(json ? { stdout: failureEnvelopeJson(envelope) } : {}), stderr: failureEnvelopeText(envelope), exitCode: VERTEX_AUTH_REFUSED_EXIT_CODE };
}
