/**
 * Commands that few people send, as the chat lists them. What they do is loaded when one of them is sent: a chat starts without it.
 * commands-later.test.ts holds the lists together with the modules.
 */
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type {
  ChatCapabilitySlashCommandInput,
  ChatCapabilitySlashCommands,
} from "./capability-surface.js";
import type { ExternalPlatformSlashCommandInput } from "./external-platform-surface.js";
import type { ReadinessSlashCommandInput } from "./readiness-surface.js";
import type { RealtimeSlashCommandInput } from "./realtime-surface.js";
import type { WorkflowGuideSlashCommandInput } from "./workflow-guide-surface.js";
import type { ConfigSafetySlashCommandInput } from "./config-surface.js";
import type { ContextSlashCommandsInput, ContextTurnContext } from "./context-surface.js";
import { bindLiveChatSession } from "./session-switch.js";
import type { SessionLifecycleSlashCommandInput } from "./session-lifecycle-surface.js";
import type { TeamSlashCommandInput, TeamSlashCommands } from "./team-surface.js";
import type { DreamSlashCommandInput } from "./dream-slash-command.js";
import type { EvalSlashCommandInput } from "./eval-surface.js";
import type { EvolveSlashCommandInput } from "./evolve-slash-command.js";
import type { LocalWorkflowSlashCommandsInput } from "./local-workflow-surface.js";
import type { PromptWorkflowSlashCommandInput, PromptWorkflowSlashContext } from "./prompt-workflow-surface.js";
import type { TourSlashCommandInput } from "./tour-surface.js";
import type { WorkflowModeSlashCommandInput, WorkflowModeSlashContext } from "./workflow-mode-surface.js";
import type { WorkflowRouteSlashCommandInput } from "./workflow-route-surface.js";
import type { BackgroundLaneSlashCommandsInput, BackgroundLaneSlashContext } from "./background-lane-surface.js";
import type { FeedbackSlashCommandInput } from "./feedback-surface.js";
import type { OperatorControlSlashCommandInput } from "./operator-controls-surface.js";
import type { PrivacySlashCommandInput } from "./privacy-surface.js";
import type { HomeSlashCommandInput } from "./home-surface.js";
import type { NowSlashCommandInput } from "./now-surface.js";
import type { NotificationsSlashCommandInput } from "./notifications-surface.js";
import type { TerminalSetupSlashCommandInput } from "./terminal-setup-surface.js";
import type { ProfilesSlashCommandInput } from "./profile-surface.js";
import type { VerificationSlashCommandInput } from "./verification-surface.js";
import type { PrCommentsSlashCommandInput } from "./pr-comments-surface.js";
import type { ChangelogSlashCommandInput } from "./changelog-surface.js";
import type { ChannelsSlashCommandInput } from "./channels-surface.js";
import type { DogfoodSlashCommandInput } from "./dogfood-surface.js";
import type { BuildAgentSlashCommandInput } from "./build-agent-surface.js";
import type { PrSlashCommandInput } from "./pr-surface.js";
import type { BugSlashCommandInput } from "./bug-surface.js";
import type { RemoteManagedSlashCommandInput } from "./remote-managed-surface.js";
import type { RetryStartSlashCommandInput } from "./retry-start-surface.js";
import type { ChatSetupSlashCommandInput } from "./setup-surface.js";

type Listed = Omit<ChatSlashCommand<never>, "run">;

const matchTokens = (...tokens: readonly string[]) => (line: string): boolean => tokens.includes(slashToken(line));

/** `load` gives the commands of the module; the one with this name runs. */
const later = <Ctx>(
  listed: Listed,
  load: () => Promise<readonly ChatSlashCommand<Ctx>[]>,
): ChatSlashCommand<Ctx> => ({
  ...listed,
  run: async (...given) => {
    const command = (await load()).find(({ name }) => name === listed.name);
    if (command === undefined) throw new Error(`${listed.name} is not in its module`);
    return await command.run(...given);
  },
});

export function externalPlatformCommandsLater<Ctx>(
  input: ExternalPlatformSlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  return EXTERNAL_PLATFORM.map((listed) =>
    later<Ctx>(listed, async () =>
      (await import("./external-platform-surface.js")).createExternalPlatformSlashCommands<Ctx>(
        input,
      ),
    ),
  );
}

export function capabilityCommandsLater<Ctx>(
  input: ChatCapabilitySlashCommandInput,
): ChatCapabilitySlashCommands<Ctx> {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> => {
    const all = (await import("./capability-surface.js")).createCapabilitySlashCommands<Ctx>(input);
    return [...all.early, ...all.mcp, all.skills, ...all.integrations];
  };
  const listed = (commands: readonly Listed[]) => commands.map((one) => later<Ctx>(one, load));
  return {
    early: listed(CAPABILITY_EARLY),
    mcp: listed(CAPABILITY_MCP),
    skills: later<Ctx>(SKILLS, load),
    integrations: listed(CAPABILITY_INTEGRATIONS),
  };
}

/** `/release` and its family, in the order of the menu. */
export function readinessCommandsLater<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> => {
    const surface = await import("./readiness-surface.js");
    return [
      surface.createM1ReleaseSlashCommand<Ctx>(input),
      surface.createM1ReleaseNotesSlashCommand<Ctx>(input),
      surface.createComponentRoutesSlashCommand<Ctx>(input),
      surface.createM1ProgressSlashCommand<Ctx>(input),
      surface.createTodosSlashCommand<Ctx>(input),
      surface.createM1BlockersSlashCommand<Ctx>(input),
      surface.createReadinessSlashCommand<Ctx>(input),
    ];
  };
  return READINESS.map((listed) => later<Ctx>(listed, load));
}

export const realtimeCommandLater = <Ctx>(
  input: RealtimeSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(REALTIME, async () => [
    (await import("./realtime-surface.js")).createRealtimeSlashCommand<Ctx>(input),
  ]);

export const workflowsCommandLater = <Ctx>(
  input: WorkflowGuideSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(WORKFLOWS, async () => [
    (await import("./workflow-guide-surface.js")).createWorkflowsSlashCommand<Ctx>(input),
  ]);

export const workflowGuideCommandLater = <Ctx>(
  input: WorkflowGuideSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(WORKFLOW_GUIDE, async () => [
    (await import("./workflow-guide-surface.js")).createWorkflowGuideSlashCommand<Ctx>(input),
  ]);

const EXTERNAL_PLATFORM: readonly Listed[] = [
  {
    name: "/platforms",
    aliases: ["/compat", "/parity"],
    summary: "external platform compatibility inventory",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/deep-research",
    summary: "run a cited local research brief in the background - /deep-research <question>",
    acceptsArgs: true,
    source: "builtin",
    resultChannel: { surface: "the background task list", inspect: "/tasks" },
  },
  {
    name: "/desktop",
    aliases: ["/app"],
    summary: "does not change session state; receipt-only desktop continuation/export guidance",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/teleport",
    aliases: ["/tp"],
    summary:
      "does not change session state; receipt-only hosted web-to-terminal continuation guidance",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/remote-control",
    aliases: ["/rc"],
    summary:
      "does not change session state; receipt-only remote-control setup guidance; no hosted control plane is opened",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/mobile",
    aliases: ["/ios", "/android"],
    summary: "does not change session state; receipt-only mobile continuation/export guidance",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/remote",
    summary:
      "does not change session state; receipt-only remote app-server handoff guidance - /remote <endpoint>",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/unarchive",
    summary:
      "does not change session state; archived-session restore receipt - /unarchive <session>",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/setup-bedrock",
    summary:
      "does not change session state; Bedrock chat setup posture: use the SDK route with static AWS auth",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/setup-vertex",
    summary: "does not change session state; Google Vertex AI setup posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/usage-credits",
    aliases: ["/extra-usage"],
    summary: "does not change session state; usage-credit and billing posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/upgrade",
    summary: "does not change session state; account upgrade posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/privacy-settings",
    summary: "does not change session state; privacy settings posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/claude-api",
    summary: "does not change session state; provider API reference posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/experimental",
    summary:
      "does not change session state; experimental feature posture - /experimental [feature]",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/enable",
    summary: "does not change session state; feature-flag enable posture - /enable <feature>",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/disable",
    summary: "does not change session state; feature-flag disable posture - /disable <feature>",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/profile",
    summary: "does not change session state; configuration profile posture - /profile <name>",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/voice",
    summary: "does not change session state; voice input setup - /voice [hold|tap|off]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/keybindings",
    summary: "does not change session state; keyboard shortcut setup posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/image",
    summary: "does not change session state; image attachment posture - /image <path>",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/chrome",
    summary: "does not change session state; browser integration posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/tui",
    summary: "does not change session state; terminal renderer posture - /tui [default|fullscreen]",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/fewer-permission-prompts",
    summary: "does not change session state; permission-prompt tuning posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/yolo",
    summary: "does not change session state; dangerous bypass posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/color",
    summary: "does not change session state; prompt color posture - /color [color|default]",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/focus",
    summary: "does not change session state; focus-view posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/scroll-speed",
    summary: "does not change session state; fullscreen scroll-speed posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/heapdump",
    summary: "does not change session state; runtime heap diagnostic posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/powerup",
    summary: "does not change session state; first-run powerup onboarding receipt",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/passes",
    summary: "does not change session state; account pass/credit posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/stickers",
    summary: "does not change session state; account extras posture",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
  {
    name: "/team-onboarding",
    summary: "does not change session state; team onboarding guide receipt",
    acceptsArgs: true,
    source: "builtin",
    hidden: true,
  },
];

const CAPABILITY_EARLY: readonly Listed[] = [
  {
    name: "/tools",
    summary: "what I can do — governed tools + risk (built-in + MCP)",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/capabilities",
    aliases: ["/capability"],
    summary: "one governed inventory for tools, MCP, apps, plugins, and skills",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/autonomy",
    summary: "autonomous organs + safety rails currently wired into this chat",
    acceptsArgs: true,
    source: "builtin",
  },
];

const CAPABILITY_MCP: readonly Listed[] = [
  {
    name: "/mcp",
    summary: "MCP servers + their bridged tools (manage with: omega mcp)",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/resources",
    summary: "reviewable MCP resource posture without probing servers",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/prompts",
    summary: "reviewable MCP prompt-template posture without probing servers",
    acceptsArgs: true,
    source: "builtin",
  },
];

const CAPABILITY_INTEGRATIONS: readonly Listed[] = [
  {
    name: "/apps",
    summary: "show app/integration surfaces visible to this chat",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/plugins",
    aliases: ["/plugin", "/reload-plugins"],
    summary: "show plugin/tool extension surfaces",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/hooks",
    summary: "show active safety/runtime hooks",
    acceptsArgs: true,
    source: "builtin",
  },
  { name: "/ide", summary: "show IDE/editor bridge status", acceptsArgs: true, source: "builtin" },
];

const READINESS: readonly Listed[] = [
  {
    name: "/release",
    aliases: ["/ship", "/m1-release", "/release-status"],
    summary:
      "first releasable chat-layer phase status plus release-proof, feature matrix, deployment readiness, checklist, release-run, persisted evidence, package verdict, package proof, package evidence, and notes receipts - /release [--json] | /release matrix --json | /release deployment --json | /release checklist --json | /release run --json | /release evidence --json | /release package --json | /release package-proof --json | /release package-evidence --json | /release notes --json",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/release-notes",
    aliases: [],
    summary: "show M-1 release notes from local release/package evidence - /release-notes [--json]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/components",
    aliases: ["/routes", "/wiring"],
    summary:
      "component route coverage for setup, memory, tools, realtime, team, safety, and handoff",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/progress",
    aliases: ["/left", "/remaining", "/todo", "/m1-progress"],
    summary: "show how much M-1 terminal chat work is left - /progress [--json]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/todos",
    aliases: [],
    summary:
      "show deterministic local M-1 todos from readiness and task evidence - /todos [--json]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/blockers",
    aliases: ["/blocked", "/m1-blockers", "/next"],
    summary: "show blocking M-1 checks and exact remediation commands - /blockers [--json]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/readiness",
    aliases: ["/m1", "/daily-driver"],
    summary: "show the M-1 terminal readiness checklist - /readiness [--json]",
    acceptsArgs: true,
    source: "builtin",
  },
];

const SKILLS: Listed = {
  name: "/skills",
  aliases: ["/reload-skills"],
  summary: "learning, skills, and capability-growth surfaces",
  acceptsArgs: true,
  source: "builtin",
};

const REALTIME: Listed = {
  name: "/realtime",
  summary:
    "realtime receipt inspection; --server selects an endpoint, live network only with explicit --live or --probe",
  acceptsArgs: true,
  source: "builtin",
};

const WORKFLOWS: Listed = {
  name: "/workflows",
  aliases: [],
  summary: "list saved workflows and their last runs; /workflows help to save or fix one",
  acceptsArgs: true,
  source: "builtin",
};

const WORKFLOW_GUIDE: Listed = {
  name: "/workflow",
  aliases: ["/recipe", "/first-task", "/acceptance"],
  summary: "show reproducible terminal workflow recipes - /workflow [context-diff|m1]",
  acceptsArgs: true,
  source: "builtin",
};


export function sessionLifecycleCommandsLater<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  bindLiveChatSession(input.sessionStore, {
    sessionId: input.sessionId,
    recordId: input.sessionRecordId,
  });
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./session-lifecycle-surface.js")).createSessionLifecycleSlashCommands<Ctx>(input);
  return SESSION_LIFECYCLE.map((listed) => later<Ctx>(listed, load));
}

export function teamCommandsLater<Ctx>(
  input: TeamSlashCommandInput,
): TeamSlashCommands<Ctx> {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> => {
    const all = (await import("./team-surface.js")).createTeamSlashCommands<Ctx>(input);
    return [...all.roster, all.delegate];
  };
  return {
    roster: [later<Ctx>(TEAM_AGENTS, load), later<Ctx>(TEAM_SOCIETY, load)],
    delegate: later<Ctx>(TEAM_DELEGATE, load),
  };
}

export function contextCommandsLater<Ctx extends ContextTurnContext>(
  input: ContextSlashCommandsInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./context-surface.js")).createContextSlashCommands<Ctx>(input);
  return CONTEXT_COMMANDS.map((listed) => later<Ctx>(listed, load));
}

export function configSafetyCommandsLater<Ctx>(
  input: ConfigSafetySlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./config-surface.js")).createConfigSafetySlashCommands<Ctx>(input);
  return CONFIG_SAFETY.map((listed) => later<Ctx>(listed, load));
}

const SESSION_LIFECYCLE: readonly Listed[] = [
  {
    name: "/fork",
    summary: "go on in a chat of its own, with what was said so far - /fork [name] [turn]",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/fork"),
  },
  {
    name: "/archive",
    summary: "archive/checkpoint this session transcript",
    source: "builtin",
    match: matchTokens("/archive"),
  },
  {
    name: "/delete",
    summary: "clear this session transcript - requires /delete confirm",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/delete"),
  },
  {
    name: "/resume",
    aliases: ["/continue"],
    summary:
      "switch to a saved session by number (from /sessions, newest first) or id — new turns save there - /resume <n|session-id>",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/resume", "/continue"),
  },
  {
    name: "/history",
    aliases: ["/transcript", "/search", "/find"],
    summary:
      "search or inspect this transcript - /history [query] · /history --all <query> searches every session",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/history", "/transcript", "/search", "/find"),
  },
  {
    name: "/export",
    summary: "export the current transcript - /export [file], or everything of the project - /export --archive [file]",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/export"),
  },
  {
    name: "/offload",
    aliases: ["/cloud"],
    summary:
      "queue a task to run without a terminal (/cloud: in an E2B or Daytona sandbox); this version has no runner, so it stays queued — /offload <task> | /cloud <task> | confirm | list | review [id]",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/offload", "/cloud"),
  },
];

const TEAM_AGENTS: Listed = {
  name: "/agents",
  summary: "agent/subagent roster, scopes, and delegation routes",
  source: "builtin",
  match: matchTokens("/agents"),
};

const TEAM_SOCIETY: Listed = {
  name: "/society",
  summary: "society/subagent capability surface and read-only team plans",
  acceptsArgs: true,
  source: "builtin",
  match: matchTokens("/society"),
};

const TEAM_DELEGATE: Listed = {
  name: "/delegate",
  summary: "hand a task to a focused sub-agent \u2014 /delegate <researcher|coder> <task>",
  acceptsArgs: true,
  source: "builtin",
};

const CONTEXT_COMMANDS: readonly Listed[] = [
  {
    name: "/context",
    summary: "show current chat context snapshot",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/copy-context",
    summary: "copy current chat context snapshot",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/copy-context"),
  },
  {
    name: "/add",
    summary: "pin workspace file/dir into future turns \u2014 /add <path...>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/mention",
    summary: "pin mentioned workspace file/dir as read-only context \u2014 /mention <path...>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/read-only",
    aliases: ["/readonly"],
    summary: "pin file/dir as read-only context \u2014 /read-only <path...>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/drop",
    summary: "remove pinned context \u2014 /drop <path|all>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/map",
    summary: "show workspace file + symbol map",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/map-refresh",
    summary: "refresh and show workspace file + symbol map",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/load",
    summary: "load a workspace file as the next prompt \u2014 /load <path>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/save",
    summary: "save latest assistant reply \u2014 /save <path> [--force]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/import",
    summary:
      "import a workspace file, or inspect Claude/Codex/AGENTS import setup - /import <path|status|claude|codex|agents>",
    acceptsArgs: true,
    source: "builtin",
  },
];

const CONFIG_SAFETY: readonly Listed[] = [
  {
    name: "/config",
    summary: "show effective non-secret chat config",
    source: "builtin",
    match: matchTokens("/config"),
    acceptsArgs: true,
  },
  {
    name: "/settings",
    summary: "show effective settings (alias of /config)",
    source: "builtin",
    match: matchTokens("/settings"),
    acceptsArgs: true,
  },
  {
    name: "/debug-config",
    summary: "structured config/debug settings snapshot",
    source: "builtin",
    match: matchTokens("/debug-config"),
    acceptsArgs: true,
  },
  {
    name: "/language",
    aliases: ["/lang", "/locale"],
    summary: "choose the chat language — /language auto|en|es|fr|de|pt-BR|ja|zh-CN",
    source: "builtin",
    acceptsArgs: true,
    match: matchTokens("/language", "/lang", "/locale"),
  },
  {
    name: "/permissions",
    aliases: ["/allowed-tools"],
    summary: "show sandbox, approval, and tool permission posture",
    source: "builtin",
    match: (line) => ["/permissions", "/allowed-tools"].includes(slashToken(line))
        && !/^\/permissions\s+(?:rules|revoke)(?:\s|$)/i.test(line.trim()),
  },
  {
    name: "/sandbox",
    summary: "show active workspace sandbox status - /sandbox [status|on|off]",
    acceptsArgs: true,
    source: "builtin",
  },
];


export const dreamCommandLater = <Ctx>(input: DreamSlashCommandInput): ChatSlashCommand<Ctx> =>
  later<Ctx>(DREAM, async () => [(await import("./dream-slash-command.js")).createDreamSlashCommand<Ctx>(input)]);

export const evolveCommandLater = <Ctx>(input: EvolveSlashCommandInput): ChatSlashCommand<Ctx> =>
  later<Ctx>(EVOLVE, async () => [(await import("./evolve-slash-command.js")).createEvolveSlashCommand<Ctx>(input)]);

export function evalCommandsLater<Ctx>(input: EvalSlashCommandInput): readonly ChatSlashCommand<Ctx>[] {
  return EVAL_COMMANDS.map((listed) =>
    later<Ctx>(listed, async () => (await import("./eval-surface.js")).createEvalSlashCommands<Ctx>(input)),
  );
}

export function tourCommandsLater<Ctx>(input: TourSlashCommandInput): readonly ChatSlashCommand<Ctx>[] {
  return TOUR_COMMANDS.map((listed) =>
    later<Ctx>(listed, async () => (await import("./tour-surface.js")).createTourSlashCommands<Ctx>(input)),
  );
}

export function localWorkflowCommandsLater<Ctx>(
  input: LocalWorkflowSlashCommandsInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./local-workflow-surface.js")).createLocalWorkflowSlashCommands<Ctx>(input);
  // The chat asks first about these two where the shell is not isolated, and their help says so only then.
  const how = "; asks first where the sandbox cannot isolate the shell";
  return LOCAL_WORKFLOW.map((listed) =>
    later<Ctx>(
      input.asksWhereNotIsolated === true && (listed.name === "/test" || listed.name === "/lint")
        ? { ...listed, summary: listed.summary.replace(" through the sandbox", how) }
        : listed,
      load,
    ),
  );
}

export function promptWorkflowCommandsLater<Ctx extends PromptWorkflowSlashContext>(
  input: PromptWorkflowSlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./prompt-workflow-surface.js")).createPromptWorkflowSlashCommands<Ctx>(input);
  return PROMPT_WORKFLOW(input.independentReviewer !== undefined).map((listed) => later<Ctx>(listed, load));
}

export function workflowModeCommandsLater<Ctx extends WorkflowModeSlashContext>(
  input: WorkflowModeSlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./workflow-mode-surface.js")).createWorkflowModeSlashCommands<Ctx>(input);
  return WORKFLOW_MODE.map((listed) => later<Ctx>(listed, load));
}

export const workflowRouteCommandLater = <Ctx>(
  input: WorkflowRouteSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(WORKFLOW_ROUTE, async () => [
    (await import("./workflow-route-surface.js")).createWorkflowRouteSlashCommand<Ctx>(input),
  ]);

const DREAM: Listed = {
  name: "/dream",
  summary:
    "run or preview a 4-phase memory sleep consolidation cycle (/dream [--dry-run|status|history|rollback <id>])",
  acceptsArgs: true,
  source: "builtin",
};

const EVOLVE: Listed = {
  name: "/evolve",
  summary:
    "run or preview a governed self-improvement & living memory reconciliation cycle (/evolve [--dry-run|--apply|status])",
  acceptsArgs: true,
  source: "builtin",
};

const EVAL_COMMANDS: readonly Listed[] = [
  {
    name: "/eval",
    summary: "score the last reply against a deterministic judge — /eval <contains|exact|regex> <text>",
    acceptsArgs: true,
    source: "builtin",
  },
];

const TOUR_COMMANDS: readonly Listed[] = [
  {
    name: "/tour",
    summary: "take a 2-minute guided tour of what omega can do — /tour [step]",
    acceptsArgs: true,
    source: "builtin",
  },
];

const LOCAL_WORKFLOW: readonly Listed[] = [
  {
    name: "/ls",
    summary: "list files through the chat sandbox \u2014 /ls [path]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/run",
    summary: "run a governed shell command \u2014 /run <command>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/test",
    summary: "run tests through the sandbox \u2014 /test [command]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/lint",
    summary: "run lint through the sandbox \u2014 /lint [command]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/git",
    summary: "run a governed git command \u2014 /git <args>",
    acceptsArgs: true,
    source: "builtin",
  },
];

const PROMPT_WORKFLOW = (hasIndependent: boolean): readonly Listed[] => [
  {
    name: "/commit",
    summary: "ask agent to prepare a governed git commit \u2014 /commit [message]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/branch",
    summary:
      "ask the agent to create/switch a governed git branch \u2014 /branch <name> (to branch this conversation, use /fork)",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/review",
    summary: hasIndependent
      ? "code-review a diff \u2014 /review [--independent] [--rubric <file>] [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]"
      : "code-review a diff \u2014 /review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/code-review",
    summary: "code-review a diff \u2014 /code-review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/security-review",
    summary: "security-review a diff \u2014 /security-review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/simplify",
    summary: "simplify code with a governed cleanup workflow \u2014 /simplify [target]",
    acceptsArgs: true,
    source: "builtin",
  },
];

const WORKFLOW_MODE: readonly Listed[] = [
  {
    name: "/ask",
    summary: "ask/read-only mode prompt \u2014 /ask <question>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/code",
    summary: "implementation mode prompt \u2014 /code <task>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/architect",
    summary: "architecture/planning prompt \u2014 /architect <problem>",
    acceptsArgs: true,
    source: "builtin",
  },
];

const WORKFLOW_ROUTE: Listed = {
  name: "/route",
  aliases: ["/routing", "/workflow-mode", "/society-mode"],
  summary: "inspect/override chat route - elastic|auto|direct|organism|society|last (also /society-mode)",
  acceptsArgs: true,
  source: "builtin",
};


export function backgroundLaneCommandsLater<Ctx extends BackgroundLaneSlashContext>(
  input: BackgroundLaneSlashCommandsInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./background-lane-surface.js")).createBackgroundLaneSlashCommands<Ctx>(input);
  return BACKGROUND_LANE.map((listed) => later<Ctx>(listed, load));
}

export function operatorControlCommandsLater<Ctx>(
  input: OperatorControlSlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./operator-controls-surface.js")).createOperatorControlSlashCommands<Ctx>(input);
  return OPERATOR_CONTROLS.map((listed) => later<Ctx>(listed, load));
}

export const feedbackCommandLater = <Ctx>(
  input: FeedbackSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(FEEDBACK_CMD, async () => [
    (await import("./feedback-surface.js")).createFeedbackSlashCommand<Ctx>(input),
  ]);

export const privacyCommandLater = <Ctx>(
  input: PrivacySlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(PRIVACY_CMD, async () => [
    (await import("./privacy-surface.js")).createPrivacySlashCommand<Ctx>(input),
  ]);

const BACKGROUND_LANE: readonly Listed[] = [
  {
    name: "/background",
    aliases: ["/bg"],
    summary:
      "start a background subagent lane \u2014 /background [researcher|coder] [--from <ref>] [--tries 1..3] <task>",
    acceptsArgs: true,
    source: "builtin",
    resultChannel: { surface: "the background task list", inspect: "/tasks" },
  },
  {
    name: "/tasks",
    aliases: ["/bashes"],
    summary: "list what runs beside the chat, and background lanes with their latest results",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/resume-task",
    summary: "resume a stale/failed background lane \u2014 /resume-task <id>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/cancel-task",
    aliases: ["/stop-task"],
    summary: "cancel a running or stale background lane \u2014 /cancel-task <id>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/task",
    summary:
      "show or follow one background lane, read its conversation, or open its worktree — /task <id> [--follow|--transcript|shell|open]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/merge-task",
    summary: "route a background artifact through the main governed turn \u2014 /merge-task <id>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/continue-task",
    summary: "send a follow-up to a background lane \u2014 /continue-task <id> <message>",
    acceptsArgs: true,
    source: "builtin",
  },
];

const OPERATOR_CONTROLS: readonly Listed[] = [
  {
    name: "/raw",
    summary: "toggle raw token output \u2014 /raw [on|off]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/verbose",
    aliases: ["/details"],
    summary: "toggle expanded tool/detail rendering \u2014 /verbose [on|off]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/fast",
    summary: "standard or fast answers, for every model - /fast [on|off|status]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/effort",
    summary: "show or set reasoning effort for this model - /effort [off|none|minimal|low|medium|high|xhigh|max]",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/personality",
    summary: "set response personality \u2014 /personality <style|default>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/output-style",
    aliases: ["/style"],
    summary: "set response output style \u2014 /output-style <style|default>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/goal",
    summary: "set or show active session goal \u2014 /goal <goal|clear>",
    acceptsArgs: true,
    source: "builtin",
  },
  {
    name: "/side",
    summary: "add side-channel instruction carried into future turns \u2014 /side <note>",
    acceptsArgs: true,
    source: "builtin",
  },
];

const FEEDBACK_CMD: Listed = {
  name: "/feedback",
  summary:
    "record operator feedback \u2014 /feedback <note>; /feedback export bundles a redacted local pack",
  acceptsArgs: true,
  source: "builtin",
};

const PRIVACY_CMD: Listed = {
  name: "/privacy",
  summary:
    "local-first posture — what is stored, where; toggle opt-in diagnostics (/privacy diagnostics on)",
  acceptsArgs: true,
  source: "builtin",
};

const SETUP_CMD: Listed = {
  name: "/setup",
  aliases: ["/onboarding", "/onboard"],
  summary:
    "first-run setup status, next step, answer-file bootstrap, questions, preview, apply, progress, smoke, verification, or guided wizard — /setup [status|next|bootstrap|check|questions|plan|apply|progress|smoke|verify|wizard]",
  acceptsArgs: true,
  source: "builtin",
};

export const setupCommandLater = <Ctx>(input: ChatSetupSlashCommandInput): ChatSlashCommand<Ctx> =>
  later<Ctx>(SETUP_CMD, async () => [
    (await import("./setup-surface.js")).createSetupSlashCommand<Ctx>(input),
  ]);

export const homeCommandLater = <Ctx>(input: HomeSlashCommandInput): ChatSlashCommand<Ctx> =>
  later<Ctx>(HOME_CMD, async () => [
    (await import("./home-surface.js")).createHomeSlashCommand<Ctx>(input),
  ]);

export const nowCommandLater = <Ctx>(input: NowSlashCommandInput): ChatSlashCommand<Ctx> =>
  later<Ctx>(NOW_CMD, async () => [
    (await import("./now-surface.js")).createNowSlashCommand<Ctx>(input),
  ]);

export const notificationsCommandLater = <Ctx>(
  input: NotificationsSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(NOTIFICATIONS_CMD, async () => [
    (await import("./notifications-surface.js")).createNotificationsSlashCommand<Ctx>(input),
  ]);

export const terminalSetupCommandLater = <Ctx>(
  input: TerminalSetupSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(TERMINAL_SETUP_CMD, async () => [
    (await import("./terminal-setup-surface.js")).createTerminalSetupSlashCommand<Ctx>(input),
  ]);

export const profilesCommandLater = <Ctx>(
  input: ProfilesSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(PROFILES_CMD, async () => [
    (await import("./profile-surface.js")).createProfilesSlashCommand<Ctx>(input),
  ]);

export const verificationCommandLater = <Ctx>(
  input: VerificationSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(VERIFICATION_CMD, async () => [
    (await import("./verification-surface.js")).createVerificationSlashCommand<Ctx>(input),
  ]);

export const prCommentsCommandLater = <Ctx>(
  input: PrCommentsSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(PR_COMMENTS_CMD, async () => [
    (await import("./pr-comments-surface.js")).createPrCommentsSlashCommand<Ctx>(input),
  ]);

export const changelogCommandLater = <Ctx>(
  input: ChangelogSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(CHANGELOG_CMD, async () => [
    (await import("./changelog-surface.js")).createChangelogSlashCommand<Ctx>(input),
  ]);

export const channelsCommandLater = <Ctx>(
  input: ChannelsSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(CHANNELS_CMD, async () => [
    (await import("./channels-surface.js")).createChannelsSlashCommand<Ctx>(input),
  ]);

export const dogfoodCommandLater = <Ctx>(
  input: DogfoodSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(DOGFOOD_CMD, async () => [
    (await import("./dogfood-surface.js")).createDogfoodSlashCommand<Ctx>(input),
  ]);

export const buildAgentCommandLater = <Ctx>(
  input: BuildAgentSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(BUILD_AGENT_CMD, async () => [
    (await import("./build-agent-surface.js")).createBuildAgentSlashCommand<Ctx>(input),
  ]);

export const prCommandLater = <Ctx>(input: PrSlashCommandInput): ChatSlashCommand<Ctx> =>
  later<Ctx>(PR_CMD, async () => [
    (await import("./pr-surface.js")).createPrSlashCommand<Ctx>(input),
  ]);

export const bugCommandLater = <Ctx>(input: BugSlashCommandInput): ChatSlashCommand<Ctx> =>
  later<Ctx>(BUG_CMD, async () => [
    (await import("./bug-surface.js")).createBugSlashCommand<Ctx>(input),
  ]);

export function remoteManagedCommandsLater<Ctx>(
  input: RemoteManagedSlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  const load = async (): Promise<readonly ChatSlashCommand<Ctx>[]> =>
    (await import("./remote-managed-surface.js")).createRemoteManagedSlashCommands<Ctx>(input);
  return REMOTE_MANAGED.map((listed) => later<Ctx>(listed, load));
}

export const retryStartCommandLater = <Ctx>(
  input: RetryStartSlashCommandInput,
): ChatSlashCommand<Ctx> =>
  later<Ctx>(RETRY_START_CMD, async () => [
    (await import("./retry-start-surface.js")).createRetryStartSlashCommand<Ctx>(input),
  ]);

const HOME_CMD: Listed = {
  name: "/home",
  aliases: ["/dashboard", "/menu"],
  summary: "show the live terminal chat control center",
  acceptsArgs: true,
  source: "builtin",
};

const NOW_CMD: Listed = {
  name: "/now",
  aliases: ["/today", "/next-step", "/cockpit"],
  summary: "the model, the next step and the running work — /now --debug for the full state",
  acceptsArgs: true,
  source: "builtin",
};

const NOTIFICATIONS_CMD: Listed = {
  name: "/notifications",
  aliases: ["/notify-status", "/presence"],
  summary:
    "show notification status and set per-event delivery: on/off toggles, an argv hook, a Telegram sink",
  acceptsArgs: true,
  source: "builtin",
};

const TERMINAL_SETUP_CMD: Listed = {
  name: "/terminal-setup",
  aliases: ["/shell-setup"],
  summary: "terminal integration status and setup commands",
  acceptsArgs: true,
  source: "builtin",
};

const PROFILES_CMD: Listed = {
  name: "/profiles",
  summary:
    "named tenants — separate credentials, budget, memory (one local user; not a security boundary); /profiles [new|use|budget|connection|export]",
  acceptsArgs: true,
  source: "builtin",
};

const VERIFICATION_CMD: Listed = {
  name: "/verify",
  summary:
    "control automatic verification or build a verification plan - /verify [off|fast|deep|status|target]",
  acceptsArgs: true,
  source: "builtin",
};

const PR_COMMENTS_CMD: Listed = {
  name: "/pr-comments",
  aliases: ["/pr_comments", "/review-comments"],
  summary: "show PR review-comment inspection commands - /pr-comments [pr]",
  acceptsArgs: true,
  source: "builtin",
};

const CHANGELOG_CMD: Listed = {
  name: "/changelog",
  aliases: ["/whatsnew"],
  summary: "what changed in this build - /changelog [all|<version>]",
  acceptsArgs: true,
  source: "builtin",
};

const CHANNELS_CMD: Listed = {
  name: "/channels",
  aliases: ["/channel", "/messaging-status", "/remotes"],
  summary: "show local delivery channel status for terminal, messaging, remote, and handoff",
  acceptsArgs: true,
  source: "builtin",
};

const DOGFOOD_CMD: Listed = {
  name: "/dogfood",
  aliases: ["/tty-check", "/dogfood-tty"],
  summary: "manual real-provider TTY release dogfood checklist",
  acceptsArgs: true,
  source: "builtin",
  match: matchTokens("/dogfood", "/tty-check", "/dogfood-tty"),
};

const BUILD_AGENT_CMD: Listed = {
  name: "/build",
  summary: "draft an agent from a brief, review the files and confirm before writing",
  acceptsArgs: true,
  source: "builtin",
  match: matchTokens("/build"),
};

const PR_CMD: Listed = {
  name: "/pr",
  summary: "push the current branch and open a draft pull request - /pr",
  acceptsArgs: true,
  source: "builtin",
};

const BUG_CMD: Listed = {
  name: "/bug",
  aliases: ["/report-bug"],
  summary: "record a local bug report receipt - /bug <summary>",
  acceptsArgs: true,
  source: "builtin",
};

const REMOTE_MANAGED: readonly Listed[] = [
  {
    name: "/connectors",
    summary: "managed-workspace connectors — available when chat is attached to a workspace",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/connectors"),
  },
  {
    name: "/webhooks",
    summary: "managed-workspace webhooks — available when chat is attached to a workspace",
    acceptsArgs: true,
    source: "builtin",
    match: matchTokens("/webhooks"),
  },
];

const RETRY_START_CMD: Listed = {
  name: "/retry-start",
  aliases: ["/restart-chat"],
  summary: "retry startup resolution — reports that startup already succeeded in this session",
  acceptsArgs: true,
  source: "builtin",
  match: matchTokens("/retry-start", "/restart-chat"),
};
