/** Authored help for remote commands. No profile lookup or token read is needed to print it. */
export function studioConnectionHelp(family: "datasets" | "experiment" | "evaluators"): string {
  const prefix = family === "experiment" ? "EXPERIMENTS" : family.toUpperCase();
  return `Use --server and --token-file together. With neither flag, set OMEGA_${prefix}_SERVER and OMEGA_${prefix}_TOKEN_FILE together, or leave both unset to use the active profile.`;
}
