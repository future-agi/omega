/**
 * `omega hub login` and `omega hub logout`. Login reads a Hub token (created in the Future AGI app's
 * Hub settings, scoped to one publisher) from `--token-stdin`, `--token-file`, or a hidden prompt,
 * checks it with `GET /me`, and stores `{registry, token, publisher}` in
 * `$XDG_CONFIG_HOME/omega/hub.json` with mode 0600. Neither command ever prints the token.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { RegistryClient, RegistryError, UNEXPECTED } from "./client.js";
import { TOKEN_PATTERN, loginPath, removeLogin, tokenPage, writeLogin } from "./config.js";

export interface LoginIo {
  readonly registry: string;
  readonly fetch: typeof fetch;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly isTty: boolean;
  readonly readStdin: () => Promise<string>;
  readonly promptHidden?: (question: string) => Promise<string>;
}

interface Me {
  readonly user: { readonly email?: string };
  readonly publishers: readonly { readonly handle: string }[];
  readonly token?: { readonly publisher: string; readonly expiresAt?: string };
}

export async function loginCommand(options: { tokenStdin: boolean; tokenFile?: string }, io: LoginIo): Promise<number> {
  const { out } = io;
  let token: string;
  if (options.tokenStdin) token = (await io.readStdin()).trim();
  else if (options.tokenFile !== undefined) {
    const file = path.resolve(io.cwd, options.tokenFile);
    if (!existsSync(file)) {
      out(`The token file ${maskEchoedValue(options.tokenFile)} does not exist.\n`);
      return 2;
    }
    token = readFileSync(file, "utf8").trim();
  } else if (io.isTty && io.promptHidden) token = (await io.promptHidden("Hub token (input hidden): ")).trim();
  else {
    out(`No token given. Create one at ${tokenPage(io.registry, io.env)}, then pipe it in: omega hub login --token-stdin < token-file\n`);
    return 2;
  }
  if (!TOKEN_PATTERN.test(token)) {
    out("That is not a Hub token (ohp_ followed by 40 letters and digits). Nothing was stored.\n");
    return 2;
  }
  let me: Me;
  try {
    me = await new RegistryClient(io.registry, io.fetch, token).json<Me>("/me", isSignedIn, { auth: true });
  } catch (error) {
    const why = error instanceof RegistryError ? `${error.message}${error.fix ? ` ${error.fix}` : ""}` : String(error);
    out(`${error instanceof RegistryError && error.code === UNEXPECTED ? "omega hub login" : `The registry at ${io.registry} did not accept the token`}: ${maskEchoedValue(why)} Nothing was stored.\n`);
    return 1;
  }
  const publisher = me.token?.publisher ?? me.publishers[0]?.handle;
  const file = writeLogin(io.env, { registry: io.registry, token, ...(publisher ? { publisher } : {}) });
  out(`Signed in to ${io.registry}${me.user.email ? ` as ${me.user.email}` : ""}${publisher ? `, publishing as ${publisher}` : ""}${me.token?.expiresAt ? `; the token expires ${cutShaped(me.token.expiresAt, 10, DATE_SHAPE)}` : ""}.\n`);
  out(`The token is stored in ${file} (mode 0600). omega hub logout removes it.\n`);
  return 0;
}

export function logoutCommand(env: NodeJS.ProcessEnv, out: (text: string) => void): number {
  const file = loginPath(env);
  out(removeLogin(env) ? `Removed ${file}. Revoke the token itself in the Future AGI app's Hub settings if it should stop working.\n` : `Not signed in (no ${file}).\n`);
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedValue } from "../../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, DATE_SHAPE } from "../../display-cut.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isSignedIn } from "./answers.js";
