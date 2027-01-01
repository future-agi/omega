/**
 * The variables of a shell that limit Omega: the company's rules, the confinement of commands, where messages and traces may
 * go. A service starts with none of the shell it was installed from, so what installs one saves these with it
 * (gateway/service.ts, personal-service.ts). Without them a program that nobody watches could do more than that shell.
 *
 * Only a value that limits counts. One that gives more than no value does (`OMEGA_SHELL_CONFINEMENT=off`) is not carried on
 * by itself.
 */
const isOff = (value: string): boolean => /^(?:0|false|no|off|disabled)$/iu.test(value);
/** No value of the variable gives more than leaving it out does. */
const always = (): boolean => true;

export const RESTRICTING_VARIABLES: Readonly<Record<string, (value: string) => boolean>> = {
  // The company's rules, beside the file of the system, which every program finds by itself.
  OMEGA_MANAGED_SETTINGS_PATH: always,
  OMEGA_MANAGED_POLICY_CACHE_PATH: always,
  // What commands and tools may do. An unknown word for the confinement counts as `required`.
  OMEGA_SHELL_CONFINEMENT: (value) => value.toLowerCase() !== "off",
  OMEGA_BROWSER_UPLOADS: isOff,
  OMEGA_BROWSER_DOWNLOADS: isOff,
  OMEGA_ORCHESTRATION_SCRIPTS: isOff,
  OMEGA_SOCIETY_AUTO: isOff,
  OMEGA_SESSION_MESSAGING: isOff,
  OMEGA_ANTHROPIC_SERVER_TOOLS: isOff,
  // A tool that a chat wrote itself is taken in only with evidence.
  OMEGA_FORGE_GOVERNED: (value) => /^(?:1|true)$/u.test(value),
  // Where messages, keys and requests may go.
  OMEGA_LOCAL_ONLY: always,
  OMEGA_OFFLINE: always,
  OMEGA_CLOUD_ONLY: always,
  // What is reported or written down.
  OMEGA_TRACE_EXPORT_MODE: always,
  OMEGA_FI_TRACING: isOff,
  OTEL_SDK_DISABLED: always,
  OMEGA_TELEMETRY: isOff,
  DO_NOT_TRACK: always,
  OMEGA_RECORD_TOOL_ARGUMENTS: isOff,
  OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT: always,
};

/** The limits that are set in `env`, with their values as they stand there. */
export function restrictingVariables(env: NodeJS.ProcessEnv): Readonly<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const [name, limits] of Object.entries(RESTRICTING_VARIABLES)) {
    const value = env[name];
    if (value !== undefined && value.trim() !== "" && limits(value.trim())) found[name] = value;
  }
  return found;
}
