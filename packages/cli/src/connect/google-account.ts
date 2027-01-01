import type { OwnCliContext } from "./own-cli.js";
import { readGoogleAdcAuthorizedUser } from "./vertex-adc.js";

/**
 * Gemini with a Google account and no OAuth client of the person's own. Google allows the client of Gemini CLI only in
 * Gemini CLI, and Omega has none of its own, so the account signs in through the Google Cloud CLI. Its models then come
 * from Vertex AI, and the Google Cloud project pays.
 */
export const GOOGLE_WAYS =
  "Gemini works in two ways:\n" +
  "  1) Your Google account, through the Google Cloud CLI: Gemini on Vertex AI, billed to your Google Cloud project\n" +
  "  2) A Gemini API key from https://aistudio.google.com/apikey\n";
export const GOOGLE_WAY_QUESTION = "Choose [1-2]: ";

/** Whether an answer to {@link GOOGLE_WAY_QUESTION} is the account. Everything else goes on to the key, as before. */
export const isGoogleAccountAnswer = (answer: string): boolean =>
  /^(?:1|account|google|gcloud|vertex)$/iu.test(answer.trim());

/** Signs in to the Google Cloud CLI unless it is already. True once it has an account for other programs. */
export async function signInToGcloud(context: OwnCliContext): Promise<boolean> {
  const { out, err, env, isHeadless, run } = context;
  if (readGoogleAdcAuthorizedUser(env).ok) return true;
  const login = ["auth", "application-default", "login"];
  const args = isHeadless ? [...login, "--no-launch-browser"] : login;
  out("Signing in with `gcloud auth application-default login`...\n");
  const { code } = await run("gcloud", args, { env, isShown: true });
  if (code === 0) return true;
  err("The Google Cloud CLI did not finish the sign-in, so nothing was stored.\n");
  return false;
}
