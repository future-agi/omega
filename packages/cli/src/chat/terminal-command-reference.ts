import { CHAT_COMMAND_GUIDE_LOOP } from "./command-center.js";

export interface ChatTerminalCommandReference {
  readonly protocol: "omega-chat-terminal-command-reference/v0";
  readonly setupCommands: readonly string[];
  readonly guideCommands: readonly string[];
  readonly handoffCommands: readonly string[];
  readonly preferenceCommands: readonly string[];
  readonly valueSets: {
    readonly theme: readonly string[];
    readonly statusline: readonly string[];
    readonly keymap: readonly string[];
    readonly vim: readonly string[];
    readonly title: readonly string[];
  };
  readonly safeNextCommands: readonly string[];
}

export const CHAT_TERMINAL_COMMAND_REFERENCE: ChatTerminalCommandReference = {
  protocol: "omega-chat-terminal-command-reference/v0",
  setupCommands: ["/terminal-setup --json", "/shell-setup --json"],
  guideCommands: CHAT_COMMAND_GUIDE_LOOP,
  handoffCommands: ["/copy-context --json", "/handoff --json", "/sessions --json", "/channels --json", "/notifications --json"],
  preferenceCommands: [
    "/title <title|clear> [--json]",
    "/theme auto|plain|color [--json]",
    "/statusline on|off [--json]",
    "/keymap [--json]",
    "/vim [--json]"
  ],
  valueSets: {
    theme: ["auto", "plain", "color"],
    statusline: ["on", "off"],
    keymap: ["default", "vim"],
    vim: ["on", "off"],
    title: ["<title>", "clear", "reset", "none"]
  },
  safeNextCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"]
};
