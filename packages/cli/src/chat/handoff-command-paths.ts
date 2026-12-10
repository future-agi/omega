export const CHAT_MANUAL_HANDOFF_COMMANDS = [
  "/copy-context --json",
  "/handoff --json",
  "/sessions --json",
  "/channels --json",
  "/notifications --json"
] as const;

export const CHAT_MESSAGING_HANDOFF_VERIFY_COMMANDS = [
  "/channels --json",
  "/notifications --json"
] as const;
