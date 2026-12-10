/**
 * OMEGA-QA-034 — whether the backend this chat is running on holds a credential at all.
 *
 * One concern: separating "which backend is answering" from "which account is signed in".
 *
 * `/logout` reported `Signed in now: echo · model echo` and told the operator to run
 * `omega auth logout`, and the JSON proposed Anthropic/OpenAI OAuth and restart commands — for a
 * session with no account configured. `echo` is a local, offline backend; there is no sign-in to
 * end, so every one of those commands was a no-op the operator had no way to know was a no-op.
 *
 * The set below is the closed list of backends that run without credentials. Anything else is
 * treated as credentialed, so a new provider defaults to the safe answer (show the logout runbook)
 * rather than silently claiming there is nothing to sign out of.
 */

/** Backends that answer locally and never hold an account credential. */
const CREDENTIAL_FREE_BACKENDS: ReadonlySet<string> = new Set([
  "echo",
  "local",
  "offline",
  "fixture",
  "mock",
  "stub",
  "none"
]);

export type ChatBackendCredentialPosture = "credentialed" | "credential-free";

/**
 * The posture for a provider/backend pair. Either name matching a credential-free backend is
 * enough — `--backend echo` reports `echo` through both seams depending on the surface.
 */
export function backendCredentialPosture(
  providerId: string,
  backend?: string
): ChatBackendCredentialPosture {
  const names = [providerId, backend]
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
  if (names.length === 0) {
    return "credentialed";
  }
  return names.some((name) => CREDENTIAL_FREE_BACKENDS.has(name)) ? "credential-free" : "credentialed";
}

export function backendHoldsCredential(providerId: string, backend?: string): boolean {
  return backendCredentialPosture(providerId, backend) === "credentialed";
}
