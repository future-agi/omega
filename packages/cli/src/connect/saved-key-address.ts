/**
 * A saved key or sign-in goes to the address it was saved for. The person can send it elsewhere, with a variable or an option; a
 * command that runs as an Omega tool call cannot. This is asked wherever a saved one meets an address: `backend.ts`,
 * `providers/resolve-selection.ts` and the gateway commands. A key in the environment is not asked about: nobody saved it.
 */
import { insideOmega, type CommandOrigin } from "./inside-omega.js";

type Values = Readonly<Record<string, string | undefined>>;

/** The variable that would send what is saved for `vendor` to another address, or undefined. `meta` is what was saved with it. */
export function variableThatMovesIt(
  vendor: string,
  signIn: boolean,
  env: Values,
  meta: Values = {},
): string | undefined {
  const madeFor = (field: string): string | undefined => meta[field]?.trim() || undefined;
  const moved = (variable: string, ...own: readonly string[]): string | undefined =>
    isElsewhere(Object.hasOwn(env, variable) ? env[variable] : undefined, own)
      ? variable
      : undefined;
  switch (vendor) {
    case "openai":
    case "openai-chatgpt":
      // The ChatGPT sign-in never goes to this server.
      return signIn ? undefined : moved("OPENAI_BASE_URL", "api.openai.com");
    case "anthropic":
      return moved("ANTHROPIC_BASE_URL", "api.anthropic.com");
    case "openrouter":
      return moved("OPENROUTER_BASE_URL", "openrouter.ai");
    case "ollama": {
      const local = ["localhost", "127.0.0.1"].flatMap((host) => [host, `${host}:11434`]);
      return moved("OLLAMA_HOST", ...local, ...local.map((host) => `http://${host}`));
    }
    case "azure": {
      const resource = madeFor("resourceName");
      if (resource !== undefined)
        return moved("AZURE_OPENAI_ENDPOINT", `${resource}.openai.azure.com`);
      return (
        moved("AZURE_OPENAI_ENDPOINT") ??
        moved("AZURE_OPENAI_RESOURCE") ??
        moved("AZURE_OPENAI_RESOURCE_NAME")
      );
    }
    case "snowflake-cortex":
      return madeFor("snowflakeAccount") ? undefined : moved("SNOWFLAKE_ACCOUNT");
    case "github-copilot":
      return madeFor("enterpriseHost")
        ? undefined
        : moved("GH_HOST", "github.com", "www.github.com");
    case "gitlab":
      // A sign-in is renewed at the server in GITLAB_HOST.
      return madeFor("gitlabInstanceUrl")
        ? undefined
        : (moved("GITLAB_INSTANCE_URL", "gitlab.com", "www.gitlab.com") ??
            moved("GITLAB_HOST", "gitlab.com", "www.gitlab.com"));
    default:
      return undefined;
  }
}

/**
 * Whether a value names anything but one of the hosts of `own`. Only the plain spelling counts as own, with or without `https://` and
 * with a path: an address can be written in many ways, and what this would read differently from the request must not pass.
 */
function isElsewhere(value: string | undefined, own: readonly string[]): boolean {
  const named = value?.trim().toLowerCase();
  if (!named) return false;
  const rest = named.startsWith("https://") ? named.slice("https://".length) : named;
  return !own.some(
    (host) => rest === host.toLowerCase() || rest.startsWith(`${host.toLowerCase()}/`),
  );
}

/** Why what is saved for `vendor` is not sent, in one line; undefined where it goes to its own address or the person runs the command. */
export function savedKeyRefusal(
  vendor: string,
  saved: { readonly signIn: boolean; readonly meta?: Values | undefined },
  env: NodeJS.ProcessEnv,
): string | undefined {
  const variable = variableThatMovesIt(vendor, saved.signIn, env, saved.meta);
  if (variable === undefined) return undefined;
  // A chat of the person can run below another one, so only the marker of a tool call counts here.
  return addressRefusal(`${vendor} ${saved.signIn ? "sign-in" : "key"}`, variable, {
    env,
    ancestry: () => [],
  });
}

/** The end of the line: what the person can do. */
export const SEND_IT_YOURSELF = "To send it there, run the command in a terminal of your own.";

/** The line of the refusal, or undefined where the person runs the command. `named` is the variable or option that names the address. */
export function addressRefusal(what: string, named: string, by: CommandOrigin): string | undefined {
  if (!insideOmega(by)) return undefined;
  return `Not sent: this command runs inside Omega, where a model can write it, and your saved ${what} goes only to the address it was saved for. ${named} names another one. ${SEND_IT_YOURSELF}`;
}
