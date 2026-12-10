// A secret's environment variable name: ASCII letters, digits and underscores, not starting with a digit, at most 255 characters (the
// shape `--secret NAME` takes). Checked by code point, not by a regular expression: the names come from files a clone can carry.

/** True when `name` is a valid secret environment variable name: ASCII letters, digits and `_`, not starting with a digit, 1 to 255 characters. */
export function isEnvironmentName(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) return false;
  for (let at = 0; at < name.length; at += 1) {
    const code = name.charCodeAt(at), letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (!letter && !(at > 0 && code >= 48 && code <= 57)) return false;
  }
  return true;
}

/**
 * Process names a recorded secret NAME is never read from the environment as, and never printed as (`--secret NAME`, `export NAME=`), even
 * for a proven revision: they describe this shell or steer this program and its children rather than hold a deployment's secret (the
 * login and shell identity, the dynamic loader and runtime hooks, this tool's OMEGA_* control names, the Docker client's daemon choice,
 * and names other programs obey for where they connect, load code or find credentials). Given with --secret on the command line they still work.
 */
const PROCESS_NAMES: ReadonlySet<string> = new Set(["PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "SHLVL", "TERM", "HOSTNAME", "TMPDIR", "LANG",
  "NODE_OPTIONS", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "BASH_ENV", "ENV", "IFS", "PS4", "PROMPT_COMMAND", "NODE_PATH",
  "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "PYTHONPATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSH_AUTH_SOCK", "GIT_SSH_COMMAND",
  "KUBECONFIG", "XDG_CONFIG_HOME", "DOCKER_TLS_VERIFY", "DOCKER_BUILDKIT", "TERM_PROGRAM"]);
const PROCESS_PREFIXES: readonly string[] = ["OMEGA_", "LC_", "LD_", "DYLD_"];

/** A process name (above), compared case-insensitively. */
export function isProcessControlName(name: string): boolean {
  const upper = name.toUpperCase();
  return PROCESS_NAMES.has(upper) || PROCESS_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** Whether a recorded secret NAME may be read from the environment or printed in a command: a variable's name that is no process name. */
export function isPrintableSecretName(name: unknown): name is string {
  return isEnvironmentName(name) && !isProcessControlName(name);
}

/**
 * Settings a plain deploy never carries forward from a revision's env-set settings (envSetCarry in local-docker.ts), even when that
 * revision is proven this machine's: names that steer how the server's runtime loads code (the Node, Python, Ruby, Perl and Java hooks,
 * the dynamic loader's LD_* and DYLD_*, a shell's startup file) or where it connects and whom it trusts (every *_BASE_URL, every *_PROXY,
 * the CA bundles and TLS switch, Git's ssh command). A deploy that means one passes it itself (--env or langgraph.json); that is unaffected.
 */
const UNCARRIED_NAMES: ReadonlySet<string> = new Set(["NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "PYTHONPATH",
  "PYTHONSTARTUP", "PYTHONHOME", "RUBYOPT", "PERL5OPT", "JAVA_TOOL_OPTIONS", "BASH_ENV", "ENV", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "GIT_SSH_COMMAND"]);
const UNCARRIED_PREFIXES: readonly string[] = ["LD_", "DYLD_"];
const UNCARRIED_SUFFIXES: readonly string[] = ["_BASE_URL", "_PROXY"];

/** A setting name (above) env-set settings are never carried as, compared case-insensitively. */
export function isUncarriedSettingName(name: string): boolean {
  const upper = name.toUpperCase();
  return UNCARRIED_NAMES.has(upper) || UNCARRIED_PREFIXES.some((prefix) => upper.startsWith(prefix)) || UNCARRIED_SUFFIXES.some((suffix) => upper.endsWith(suffix));
}
