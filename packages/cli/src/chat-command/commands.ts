export const CHAT_COMMAND_QUIT_COMMANDS = new Set(["/exit", "/quit", ":q", "exit", "quit"]);
export const CHAT_COMMAND_STOP_COMMANDS = new Set(["/stop", "/cancel"]);

export function isHomeControlCenterCommand(line: string): boolean {
  const trimmed = line.trim();
  const token = trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (token !== "/home" && token !== "/dashboard" && token !== "/menu") {
    return false;
  }
  return trimmed.slice(token.length).trim().length === 0;
}
