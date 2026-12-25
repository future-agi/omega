/**
 * A server that a variable of the environment names in place of a provider's own, for a saved sign-in that was not made for
 * it. Whoever runs that server gets the token of the person's account. No import: `startup-fast-path.ts` reads this too.
 */
export interface OtherServer {
  readonly host: string;
  /** The variable that names it. */
  readonly variable: string;
}

type Values = Readonly<Record<string, string | undefined>>;

/** `meta` is what the saved sign-in says about itself: the server it was made for, when that is not the provider's own. */
export function otherServerFor(
  vendor: string,
  env: Values,
  meta: Values = {},
): OtherServer | undefined {
  switch (vendor) {
    case "anthropic":
      return named(env, "ANTHROPIC_BASE_URL", ["api.anthropic.com"]);
    case "github-copilot":
      return meta["enterpriseHost"]?.trim()
        ? undefined
        : named(env, "GH_HOST", ["github.com", "www.github.com"]);
    case "gitlab":
      return meta["gitlabInstanceUrl"]?.trim()
        ? undefined
        : named(env, "GITLAB_INSTANCE_URL", ["gitlab.com", "www.gitlab.com"]);
    default:
      return undefined;
  }
}

/** The server in `variable`, unless it is one of the provider's `own`. */
function named(env: Values, variable: string, own: readonly string[]): OtherServer | undefined {
  const value = (Object.hasOwn(env, variable) ? env[variable] : undefined)?.trim();
  if (!value) return undefined;
  // As fetch reads it: `https:host` is a whole address too, and `host:8080` is none.
  const whole = URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);
  const address = whole ? value : `https://${value}`;
  const host = URL.canParse(address) ? new URL(address).host.toLowerCase() : "";
  return host === "" || own.includes(host) ? undefined : { host, variable };
}
