/**
 * What to do when a provider that the person added refuses its key. `/login` and `omega login` know vendors only, so the
 * general advice ("type /login") leads nowhere for one. The advice here names the provider, its address and where its key
 * comes from, and never the key.
 */
import { connectedAddress } from "../connect/model-registry-overlay.js";
import { maskEchoedValue } from "../environment-variable-name.js";
import { CLASSIFIED_TURN_FAILURE_HEADLINES, isAuthError } from "./auth-error-hint.js";
import { connectedAddresses } from "./custom-providers/connected-address.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";

export interface OwnProviderKeyRefusal {
  readonly id: string;
  /** `team (https://llm.example.com/v1) refused the key in $TEAM_KEY.` */
  readonly refused: string;
  /** The way on inside a chat. */
  readonly inChat: string;
  /** The way on at a shell. */
  readonly inShell: string;
}

/** The refusal of the added provider `id`, or `undefined` when `id` is no provider the person added. */
export function ownProviderKeyRefusal(
  id: string | undefined,
  env: NodeJS.ProcessEnv,
): OwnProviderKeyRefusal | undefined {
  const wanted = id?.trim().toLowerCase();
  const own = loadCustomProviders(env).find((provider) => provider.id.toLowerCase() === wanted);
  if (own === undefined) return undefined;
  const address = connectedAddresses(own.id).at(-1) ?? connectedAddress(own.baseUrl ?? "");
  const name = maskEchoedValue(address === "" ? own.id : `${own.id} (${address})`);
  if (own.credentialRef !== undefined) {
    return {
      id: own.id,
      refused: `${name} refused its stored key.`,
      inChat: `type /provider rotate ${own.credentialRef} to enter the right key, then resend.`,
      inShell: `Enter the right key with \`omega provider rotate ${own.credentialRef}\` (a script pipes it in, with --key-stdin), then run this again.`,
    };
  }
  if (own.keyless === true) {
    const auth = `"auth": { "env": "MY_KEY" }`;
    return {
      id: own.id,
      refused: `${name} asks for a key, and it was added without one.`,
      inChat: `put the key in a variable, give ${own.id} ${auth} in models.json in your Omega folder, and start Omega again.`,
      inShell: `Put the key in a variable, give ${own.id} ${auth} in models.json in your Omega folder, and run this again.`,
    };
  }
  return {
    id: own.id,
    refused: `${name} refused the key in $${own.apiKeyEnv}.`,
    inChat: `leave Omega, correct $${own.apiKeyEnv}, and start Omega again.`,
    inShell: `Correct $${own.apiKeyEnv}, then run this again.`,
  };
}

/** The card of a failed turn, with the advice for the provider `id` when it is an added one that refused its key. */
export function withOwnProviderKeyFix(
  card: string,
  id: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const [headline, ...lines] = card.split("\n");
  if (headline !== CLASSIFIED_TURN_FAILURE_HEADLINES.auth) return card;
  const refusal = ownProviderKeyRefusal(id, env);
  if (refusal === undefined) return card;
  const advised = lines.map((line) => {
    if (line.startsWith("Fix: ")) return `Fix: ${refusal.inChat}`;
    const next = line.startsWith("Diagnosis: ") ? line.indexOf(" · next=") : -1;
    return next < 0 ? line : `${line.slice(0, next)} · next=give ${refusal.id} the right key`;
  });
  return [headline, refusal.refused, ...advised].join("\n");
}

/** The line for standard error when a chat without the full screen fails for that reason, or `undefined`. */
export function ownProviderKeyRefusalLine(
  message: string,
  id: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!isAuthError(message)) return undefined;
  const refusal = ownProviderKeyRefusal(id, env);
  return refusal === undefined ? undefined : `omega chat: ${refusal.refused} ${refusal.inShell}\n`;
}
