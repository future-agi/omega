function uniqueChatCommandPath(commands: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const command of commands) {
    if (seen.has(command)) {
      continue;
    }
    seen.add(command);
    out.push(command);
  }
  return out;
}

export const CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS = uniqueChatCommandPath([
  "/home",
  "/instructions --json",
  "/onboarding --json",
  "/setup next --json",
  "/setup questions --json",
  "/setup bootstrap --write --yes --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/terminal-setup --json"
] as const);
