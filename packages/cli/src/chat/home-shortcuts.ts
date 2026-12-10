export interface ChatHomeShortcut {
  readonly key: string;
  readonly aliases: readonly string[];
  readonly label: string;
  readonly command: string;
}

export const CHAT_HOME_SHORTCUTS: readonly ChatHomeShortcut[] = [
  { key: "0", aliases: ["now", "status", "today", "next-step", "cockpit", "state", "n"], label: "Now / status", command: "/now --json" },
  { key: "1", aliases: ["instructions", "instruction", "setup", "onboarding", "onboard", "first-run", "start", "start-here", "guide", "q"], label: "Instructions", command: "/instructions --json" },
  { key: "2", aliases: ["handoff", "share", "copy", "context", "c"], label: "Handoff", command: "/copy-context --json" },
  { key: "3", aliases: ["wizard", "guided", "configure", "config", "s"], label: "Guided setup", command: "/setup wizard" },
  { key: "4", aliases: ["verify", "release", "readiness", "checklist", "ship", "proof", "r"], label: "Release readiness", command: "/release checklist --json" },
  { key: "5", aliases: ["quickstart", "commands", "command", "palette", "inventory", "help", "search", "find", "h", "?"], label: "Commands / help", command: "/quickstart" },
  { key: "6", aliases: ["summary", "recap", "session", "handover", "handover-note"], label: "Session recap", command: "/summary --json" },
  { key: "7", aliases: ["actions", "shortcuts", "after-turn", "next", "next-actions", "a"], label: "Actions", command: "/actions --json" }
];

export const CHAT_HOME_RELEASE_V1_SHORTCUT_ORDER = ["1", "0", "2", "4", "7", "5", "3", "6"] as const;

export function prioritizeChatHomeShortcuts(
  shortcuts: readonly ChatHomeShortcut[] = CHAT_HOME_SHORTCUTS
): readonly ChatHomeShortcut[] {
  const byKey = new Map(shortcuts.map((shortcut) => [shortcut.key, shortcut]));
  const prioritized = CHAT_HOME_RELEASE_V1_SHORTCUT_ORDER.flatMap((key) => {
    const shortcut = byKey.get(key);
    return shortcut === undefined ? [] : [shortcut];
  });
  const included = new Set(prioritized.map((shortcut) => shortcut.key));
  return [
    ...prioritized,
    ...shortcuts.filter((shortcut) => !included.has(shortcut.key))
  ];
}

export function resolveChatHomeShortcut(line: string): string | undefined {
  const normalized = line.trim().toLowerCase();
  return CHAT_HOME_SHORTCUTS.find((shortcut) =>
    shortcut.key === normalized ||
    shortcut.aliases.includes(normalized)
  )?.command;
}
