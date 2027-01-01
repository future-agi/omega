/**
 * The short `/help` of every chat: what people want to do, in five groups, and the command for each. The list on the full screen and
 * the text in a chat in lines both come from here. Every other command stands under `/help all` and in the list that `/` opens.
 */
export interface HelpWish {
  /** The command as it is typed; `<path>` stands for words that the person adds. */
  readonly name: string;
  readonly wish: string;
}

export interface HelpGroup {
  readonly title: string;
  readonly commands: readonly HelpWish[];
}

export const HELP_GROUPS: readonly HelpGroup[] = [
  {
    title: "Work with agents",
    commands: [
      { name: "/agents", wish: "See your agents" },
      { name: "/stop", wish: "Stop what Omega is doing" },
    ],
  },
  {
    title: "Files & undo",
    commands: [
      { name: "/undo", wish: "Undo the last changes" },
      { name: "/diff", wish: "See what changed" },
      { name: "/add <path>", wish: "Show Omega a file or folder" },
    ],
  },
  {
    title: "Model & speed",
    commands: [
      { name: "/model", wish: "Choose a model" },
      { name: "/login", wish: "Sign in or add a key" },
      { name: "/effort", wish: "Choose how long it thinks" },
    ],
  },
  {
    title: "Permissions",
    commands: [
      { name: "/mode", wish: "Choose what Omega may do" },
      { name: "/trust", wish: "Trust this folder, or stop" },
    ],
  },
  {
    title: "Chats",
    commands: [
      { name: "/new", wish: "Start a new chat" },
      { name: "/resume", wish: "Open an earlier chat" },
      { name: "/memory", wish: "See what Omega remembers" },
      { name: "/exit", wish: "Quit. Your chat is saved" },
    ],
  },
];

/** The last group of the list. In a text the last row says it. */
export const MORE_HELP: HelpGroup = {
  title: "More",
  commands: [
    { name: "/accounts", wish: "Manage pooled accounts" },
    { name: "/usage", wish: "See usage and cost" },
    { name: "/limits", wish: "Check account rate limits" },
    { name: "/status", wish: "See how this chat is set up" },
    { name: "/doctor", wish: "Check that everything works" },
    { name: "/connect", wish: "Connect other tools" },
    { name: "/keys", wish: "See all keys" },
    { name: "/help all", wish: "See all commands" },
  ],
};

export const HELP_FIRST = "Just type what you want. These are shortcuts.";

/** `/help` as text. It fits a window of 24 rows. */
export function helpText(
  more: { readonly click?: string | undefined; readonly own?: HelpGroup } = {},
): readonly string[] {
  const groups = more.own === undefined ? HELP_GROUPS : [...HELP_GROUPS, more.own];
  const width = Math.max(
    ...groups.flatMap(({ commands }) => commands.map(({ name }) => name.length)),
  );
  return [
    more.click === undefined ? HELP_FIRST : `${HELP_FIRST} ${more.click}`,
    "",
    ...groups.flatMap(({ title, commands }) => [
      title,
      ...commands.map(({ name, wish }) => `  ${name.padEnd(width)}  ${wish}`),
    ]),
    "More: /help all shows every command · /help <word> searches (e.g. /help git)",
  ];
}
