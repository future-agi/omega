// A file of its own: the start of the CLI needs this question, and not the trust card with all it loads.

/**
 * A CI run (`CI` set to anything but empty, `0` or `false`) is not asked the trust question, terminal or not: it is a
 * headless run, so the directory stays undecided (reduced) unless `--trust-directory trusted` answered in advance.
 */
export function ciEnvironment(env: NodeJS.ProcessEnv): boolean {
  const value = env["CI"];
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}
