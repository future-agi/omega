import type { OwnCliContext } from "./own-cli.js";

/**
 * Google Antigravity through its own CLI, `agy`. Google's terms let another program start the unchanged CLI, and allow
 * neither its tokens in other software nor the CLI as a bare model behind another agent. So Omega signs in with
 * `agy login`, keeps nothing of it, and offers no `--backend antigravity`: in a chat `agy -p` is a tool like any other.
 * https://antigravity.google/terms, https://antigravity.google/docs/faq
 */
export const ANTIGRAVITY_CLI = "agy";
const INSTALL_PAGE = "https://antigravity.google/docs/install";

const HOW_TO_USE =
  'Omega stores nothing of this account. In a chat, ask Omega to hand a task to it: it runs `agy -p "<task>"` in the shell, after its usual question.\n' +
  "For Gemini as the model of the chat itself: `omega login google`.\n";

/** Signs in, or says what is missing. `missing`: there is no `agy` here, and the caller may offer another way. */
export async function signInToAntigravity(
  context: OwnCliContext,
): Promise<"signed-in" | "failed" | "missing"> {
  const { out, err, env, isTty, isHeadless, run } = context;
  const isSignedIn = async () =>
    await run(ANTIGRAVITY_CLI, ["login", "--status"], { env, isShown: false });
  const before = await isSignedIn();
  if (before.isMissing === true) {
    err(
      `The Antigravity CLI (\`${ANTIGRAVITY_CLI}\`) is not installed here. Google allows this account only in its own programs, so Omega signs in through that one. Install it from ${INSTALL_PAGE}, then run \`omega login antigravity\` again.\n`,
    );
    return "missing";
  }
  if (before.code === 0) {
    out(`Already signed in to Google Antigravity (\`${ANTIGRAVITY_CLI}\`).\n${HOW_TO_USE}`);
    return "signed-in";
  }
  if (!isTty) {
    err(
      `The Antigravity CLI is not signed in, and there is no terminal here to do it. Run \`${ANTIGRAVITY_CLI} login --no-browser\` in one.\n`,
    );
    return "failed";
  }
  out(`Signing in with \`${ANTIGRAVITY_CLI} login\`...\n`);
  const login = ["login", ...(isHeadless ? ["--no-browser"] : [])];
  await run(ANTIGRAVITY_CLI, login, { env, isShown: true });
  // Its own answer counts, not how the sign-in ended.
  if ((await isSignedIn()).code !== 0) {
    err(
      `The Antigravity CLI is still not signed in. Run \`${ANTIGRAVITY_CLI} login\` to see why; an old version has no such command, \`${ANTIGRAVITY_CLI} update\` renews it.\n`,
    );
    return "failed";
  }
  out(`Signed in to Google Antigravity (\`${ANTIGRAVITY_CLI}\`).\n${HOW_TO_USE}`);
  return "signed-in";
}
