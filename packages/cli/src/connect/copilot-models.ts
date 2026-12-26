/**
 * The models that GitHub lists for one Copilot account. The list is asked where the chat sends its messages, with the short-lived token that
 * GitHub gives for the stored sign-in (copilot-token-exchange.ts).
 */
import { ownField } from "../own-fields.js";
import { vendorBaseUrl } from "./backend.js";
import { createCopilotOAuthFetch } from "./copilot-token-exchange.js";
import { modelListOffline } from "./model-list-refresh.js";
import type { ConnectCredential } from "./store.js";
import { VENDOR_PROFILES } from "./vendor-metadata.js";

/** A person waits, and GitHub is asked twice: for the token and for the list. */
const ANSWER_WITHIN_MS = 3_000;
/** The only address of Copilot that a chat of Omega speaks. */
const CHAT = "/chat/completions";

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? ownField(value, name) : undefined;

/**
 * Whether a chat of Omega can use this line of the list. It also holds models that write no chat, models that the account or its company has
 * switched off, and models without tools. And many newer ones answer at another address only: at this one they give
 * `unsupported_api_for_model` (github.com/github/copilot-cli/issues/1637). A line that names no address is an older model, which answers here.
 */
function isForChat(line: unknown): boolean {
  const abilities = field(line, "capabilities");
  const kind = field(abilities, "type");
  const places = field(line, "supported_endpoints");
  return (
    (kind === undefined || kind === "chat") &&
    field(field(line, "policy"), "state") !== "disabled" &&
    field(field(abilities, "supports"), "tool_calls") !== false &&
    (!Array.isArray(places) || places.includes(CHAT))
  );
}

/** The models that a chat can use with this sign-in, or undefined when GitHub does not tell them in time. */
export async function copilotModels(
  credential: ConnectCredential,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<readonly string[] | undefined> {
  if (credential.authMode !== "oauth" || modelListOffline(env)) return undefined;
  const address = vendorBaseUrl(
    "github-copilot",
    VENDOR_PROFILES["github-copilot"],
    env,
    credential,
  );
  const ask = createCopilotOAuthFetch({
    tokenManager: {
      getToken: () => credential.secret.reveal(),
      ensureFresh: async () => undefined,
      refreshOnUnauthorized: async () => false,
    },
    baseFetch: fetchImpl,
    compatBaseUrl: address,
    enterpriseHost: credential.meta?.enterpriseHost,
    env,
  });
  try {
    const response = await ask(`${address}/models`, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    });
    if (!response.ok) return undefined;
    const lines = field(await response.json(), "data");
    if (!Array.isArray(lines)) return undefined;
    const ids = lines.filter(isForChat).map((line) => field(line, "id"));
    // A name goes to the screen and into requests: letters, digits and the signs of a model's name, nothing else.
    const names = ids.filter(
      (id): id is string => typeof id === "string" && /^[\w][\w.:/-]{0,127}$/u.test(id),
    );
    return names.length > 0 ? [...new Set(names)] : undefined;
  } catch {
    return undefined;
  }
}
