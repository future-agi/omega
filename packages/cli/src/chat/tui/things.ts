/** What stands in the lists of `/mcp`, `/connect`, `/skills`, `/hooks` and `/plugins`: each thing in plain words, with what can be done with it. */
import { wordToCopy } from "../../copy-line.js";
import type { ConnectorStatus } from "../connectors.js";
import type { LifecycleHookEvent, LoadWorkspaceHooksResult } from "../lifecycle-hooks.js";
import type { ServerNow } from "../server-state.js";

/** A line that does something. */
export interface ThingAct {
  readonly words: string;
  readonly more?: string;
  readonly run: () => void;
}

export interface Thing {
  readonly id: string;
  readonly words: string;
  readonly more?: string;
  /** It waits for the person. */
  readonly isWarning?: boolean;
  /** Said when it is open. */
  readonly notes?: readonly string[];
  readonly acts?: readonly ThingAct[];
}

export interface Things {
  readonly title: string;
  readonly notes?: readonly string[];
  readonly all: readonly Thing[];
  /** Below the things. */
  readonly below?: readonly ThingAct[];
  /** The lines are the answers to a question that cannot be taken back: a digit typed too much answers nothing. */
  readonly isQuestion?: boolean;
  /** Esc in the list. */
  readonly onBack?: () => void;
}

export interface SkillsNow {
  readonly used: readonly {
    readonly name: string;
    readonly description: string;
    readonly source: string;
  }[];
  /** They wait until the folder is trusted. */
  readonly waiting: readonly { readonly name: string; readonly source: string }[];
}

export interface PluginNow {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly isOn: boolean;
  /** Its files are not the ones that were approved, so it is not started. */
  readonly isChanged?: boolean;
}

export interface ThingsHost {
  /** Sends a line as if it was typed. */
  readonly run: (line: string) => void;
  /** Puts the begin of a message into the message box. */
  readonly write: (text: string) => void;
  /** The same as text in the chat, with every detail. */
  readonly asText: () => void;
  readonly signIn?: ((server: string) => void) | undefined;
}

const count = (many: number, word: string): string => `${many} ${word}${many === 1 ? "" : "s"}`;

const asText = (host: ThingsHost): ThingAct => ({
  words: "Show everything as text",
  run: host.asText,
});

const trustFolder = (host: ThingsHost): ThingAct => ({
  words: "Trust this folder",
  more: "asks you first",
  run: () => host.run("/trust"),
});

/** A line that begins a message: nothing is sent before the person sends it. */
const begin = (host: ThingsHost, words: string, text: string): ThingAct => ({
  words,
  more: "begins the message, you send it",
  run: () => host.write(text),
});

// Connected tools -----------------------------------------------------------------------------------------------------

const stateWords = (server: ServerNow): string =>
  ({
    works: `works · ${count(server.tools, "tool")}`,
    connecting: "one moment, it is still starting",
    "sign-in": "wants you to sign in",
    key: "needs its key",
    broken: "does not work",
    off: "turned off",
  })[server.state];

function serverNotes(server: ServerNow): readonly string[] {
  const { state, why, said, key, heldBack = 0, plugin } = server;
  return [
    ...(state === "works" ? [`Omega can use ${count(server.tools, "tool")} of it.`] : []),
    ...(state === "sign-in" ? ["Omega can use it after you have signed in."] : []),
    ...(state === "key"
      ? [key === undefined ? "It refused the key that it was given." : `It needs a key: ${key}.`]
      : []),
    ...(state === "off" ? ["Its settings are kept."] : []),
    ...(why === undefined ? [] : [why]),
    ...(said === undefined ? [] : [`It says: ${said}`]),
    ...(heldBack === 0
      ? []
      : [
          `${count(heldBack, "tool")} changed since you allowed them, so Omega does not use them. /mcp trust ${server.name} allows them.`,
        ]),
    ...(plugin === undefined ? [] : [`It came with the plugin ${plugin}.`]),
  ];
}

function serverActs(server: ServerNow, host: ThingsHost): readonly ThingAct[] {
  const { name, state, key, plugin } = server;
  const { signIn } = host;
  /** What the settings of the person say; those of a plugin's server are the plugin's. */
  const own = (words: string, line: string): readonly ThingAct[] =>
    plugin === undefined ? [{ words, run: () => host.run(line) }] : [];
  if (state === "off") return own("Turn it on", `/mcp enable ${name}`);
  return [
    ...(state === "sign-in" && signIn !== undefined
      ? [{ words: "Sign in", more: "opens your browser", run: () => signIn(name) }]
      : []),
    ...(state === "key" && key !== undefined
      ? [
          {
            words: "Give it the key",
            more: "what you type is not shown",
            run: () => host.run(`/mcp key ${key}`),
          },
        ]
      : []),
    ...(state === "works" ? own("Choose what Omega may use of it", `/mcp tools ${name}`) : []),
    ...own(state === "works" ? "Start it again" : "Try again", `/mcp reconnect ${name}`),
    ...(state === "broken"
      ? [
          begin(
            host,
            "Let Omega find out why",
            `The connected tool “${name}” does not work. Find out why with \`omega mcp test ${wordToCopy(name, "NAME")}\` and tell me what to change.`,
          ),
        ]
      : []),
    ...own("Turn it off", `/mcp disable ${name}`),
  ];
}

export interface ExternalServerDiscoverySummary {
  readonly hints: readonly string[];
  readonly sources: readonly { readonly source: string; readonly label: string; readonly count: number }[];
}

export function serverThings(
  servers: readonly ServerNow[],
  host: ThingsHost,
  external?: ExternalServerDiscoverySummary,
): Things {
  const baseNotes =
    servers.length === 0
      ? [
          "Nothing is connected yet. With a connected tool Omega works in your other programs, such as GitHub, Notion or a database.",
        ]
      : [];
  const externalNotes = external?.hints ?? [];
  const importActs = (external?.sources ?? []).map(({ source, label, count: n }) => ({
    words: `Import ${n} from ${label}`,
    more: `/mcp import ${source}`,
    run: () => host.run(`/mcp import ${source}`),
  }));
  return {
    title: "Connected tools",
    notes: [...baseNotes, ...externalNotes],
    all: servers.map((server) => ({
      id: server.name,
      words: server.name,
      more: stateWords(server),
      isWarning: ["sign-in", "key", "broken"].includes(server.state),
      notes: serverNotes(server),
      acts: serverActs(server, host),
    })),
    below: [...importActs, { words: "Connect another one", run: () => host.run("/connect") }, asText(host)],
  };
}

const TOOLS_NAMED = 6;

/** After `/mcp add`: the server answers and its settings are saved. Its tools are used only after the first or second line. */
export function addedServerQuestion(
  name: string,
  tools: readonly string[],
  does: { readonly run: (line: string) => void; readonly later: (text: string) => void },
): Things {
  const more = tools.length - TOOLS_NAMED;
  const later = (): void => does.later(`${name} is saved. Omega uses it from the next start on.`);
  return {
    title: `${name} answers. Use it in this chat?`,
    notes: [
      tools.length === 0
        ? "It has no tools yet."
        : `It has ${count(tools.length, "tool")}: ${tools.slice(0, TOOLS_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
    ],
    all: [],
    below: [
      { words: "Yes, use it now", run: () => does.run(`/mcp reconnect ${name}`) },
      {
        words: "Choose what Omega may use of it",
        run: () => does.run(`/mcp tools ${name}`),
      },
      { words: "Not now", more: "from the next start on", run: later },
    ],
    isQuestion: true,
    onBack: later,
  };
}

// What can be connected -----------------------------------------------------------------------------------------------

const NEEDS = {
  none: "It works at once.",
  api_key: "You need a key of it.",
  oauth: "You sign in with your browser.",
  "local-setup": "It needs some setup on this computer first.",
};

export function connectorThings(catalog: readonly ConnectorStatus[], host: ThingsHost): Things {
  const sorted = [...catalog].sort(
    (one, other) =>
      Number(other.connected) - Number(one.connected) || one.label.localeCompare(other.label),
  );
  return {
    title: "What do you want to connect?",
    all: sorted.map(({ id, label, summary, auth, connected, setupNote }) => ({
      id,
      words: label,
      more: connected ? "in your connected tools" : summary,
      notes: [
        summary,
        ...(connected
          ? ["It is in your connected tools already."]
          : [NEEDS[auth], ...(setupNote === undefined ? [] : [setupNote])]),
      ],
      acts: [
        connected
          ? { words: "Look at your connected tools", run: () => host.run("/mcp") }
          : { words: "Connect it", run: () => host.run(`/connect ${id}`) },
      ],
    })),
    below: [
      {
        words: "One that is not in this list",
        more: "/mcp add, then a name and its address or its program",
        run: () => host.write("/mcp add "),
      },
      { ...asText(host), more: "also messages, phone and notifications" },
    ],
  };
}

// Skills --------------------------------------------------------------------------------------------------------------

export function skillThings({ used, waiting }: SkillsNow, host: ThingsHost): Things {
  return {
    title: "Skills",
    notes: [
      used.length + waiting.length === 0
        ? "No skills yet. A skill is a file that tells Omega how you want a kind of work done, for example your release notes."
        : "Omega takes the right one by itself. In a message, @ and its name takes it for sure.",
    ],
    all: [
      ...used.map(({ name, description, source }) => ({
        id: `used:${name}:${source}`,
        words: name,
        more: description,
        notes: [description, `It stands in ${source}`],
        acts: [begin(host, "Use it now", `@${name} `)],
      })),
      ...waiting.map(({ name, source }) => ({
        id: `waiting:${name}:${source}`,
        words: name,
        more: "not used, you have not trusted this folder",
        isWarning: true,
        notes: [
          "Omega does not use it, because you have not said that you trust this folder.",
          `It stands in ${source}`,
        ],
        acts: [trustFolder(host)],
      })),
    ],
    below: [
      begin(host, "Let Omega write a new one", "Write a skill in .omega/skills that "),
      asText(host),
    ],
  };
}

// Hooks ---------------------------------------------------------------------------------------------------------------

const WHEN: Readonly<Record<LifecycleHookEvent, string>> = {
  SessionStart: "when a chat begins",
  UserPromptSubmit: "when you send a message",
  PreToolUse: "before a step",
  PostToolUse: "after a step",
  PostToolUseFailure: "after a step that failed",
  FileChanged: "when a file has changed",
  Stop: "when Omega is done",
  Notification: "when Omega calls you",
  WorktreeCreate: "when a helper gets its own copy of the project",
};

const NOT_USED = {
  untrusted_workspace: "you have not said that you trust this folder",
  managed_policy_disabled: "your company has turned hooks off",
  symlink_escape: "the file lies outside this folder",
  invalid_config: "the file has a mistake",
};

export function hookThings(found: LoadWorkspaceHooksResult, host: ThingsHost): Things {
  const { skipped, errors = [] } = found;
  const off = skipped === undefined || skipped === "not_configured" ? undefined : NOT_USED[skipped];
  const all = [...(found.hooksByEvent ?? [])].flatMap(([event, hooks]) =>
    hooks.map((hook, at): Thing => {
      const command = [hook.command, hook.args ?? []].flat().join(" ");
      const tools = hook.matchers.filter((matcher) => matcher !== "*" && matcher !== "");
      return {
        id: `${event}-${at}`,
        words: hook.name ?? command,
        more: `${WHEN[event]}${hook.enabled ? "" : " · turned off"}`,
        isWarning: off !== undefined,
        notes: [
          `Runs ${WHEN[event]}${tools.length === 0 ? "" : `, only for ${tools.join(", ")}`}: ${command}`,
          ...(off === undefined ? [] : [`Not used now: ${off}.`]),
          ...(hook.enabled ? [] : ["It is turned off in its file."]),
        ],
        acts: skipped === "untrusted_workspace" ? [trustFolder(host)] : [],
      };
    }),
  );
  return {
    title: "Hooks",
    notes: [
      all.length === 0
        ? "No hooks yet. A hook is a command that runs by itself, for example your tests each time Omega is done."
        : "Commands that run by themselves. They stand in .omega/hooks.json.",
      ...(off === undefined ? [] : [`Not used now: ${off}.`]),
      ...errors.slice(0, 1),
    ],
    all,
    below: [
      begin(host, "Let Omega write a new one", "Write a hook in .omega/hooks.json that "),
      asText(host),
    ],
  };
}

// Plugins -------------------------------------------------------------------------------------------------------------

export function pluginThings(plugins: readonly PluginNow[], host: ThingsHost): Things {
  return {
    title: "Plugins",
    notes: [
      plugins.length === 0
        ? "No plugins yet. A plugin brings tools and skills that somebody else has made."
        : "What they bring stands in the lists of connected tools and skills.",
      "In a terminal, omega plugins search finds one, and omega plugins add takes it in.",
    ],
    all: plugins.map(({ id, name, version, description, isOn, isChanged = false }) => ({
      id,
      words: name,
      more: `${isChanged ? "changed, not started" : isOn ? "on" : "turned off"} · ${description}`,
      isWarning: isChanged,
      notes: [
        description,
        `Version ${version}.${isChanged ? " Its files are not the ones you approved, so it is not started." : ""}`,
      ],
      acts: [
        ...(isChanged ? [{ words: "See what changed", more: "and approve it", run: () => host.run(`/plugins update ${wordToCopy(id, "ID")}`) }] : []),
        isOn
          ? { words: "Turn it off", run: () => host.run(`/plugins disable ${wordToCopy(id, "ID")}`) }
          : { words: "Turn it on", run: () => host.run(`/plugins enable ${wordToCopy(id, "ID")}`) },
        { words: "Check its files", run: () => host.run(`/plugins verify ${wordToCopy(id, "ID")}`) },
        { words: "Show what it brings", run: () => host.run(`/plugins inspect ${wordToCopy(id, "ID")}`) },
      ],
    })),
    below: [
      ...(plugins.length === 0 ? [] : [{ words: "Read the plugins again", run: () => host.run("/plugins reload") }]),
      { words: "Connected tools", run: () => host.run("/mcp") },
      { words: "Skills", run: () => host.run("/skills") },
      asText(host),
    ],
  };
}
