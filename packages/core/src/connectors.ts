/**
 * The connector catalog: declarations of the channels, tools, model routes, automations, realtime
 * surfaces, workspace and external integrations an Omega agent can be set up with, plus a builder for a
 * personal agent kit that uses them.
 *
 * A catalog entry is a declaration, not a grant. It names the tools, skills, auth modes and environment
 * variables a connector needs, and it connects nothing by itself. `createPersonalAgentKit` turns a list
 * of connector ids into an agent spec, a blueprint, a workflow and workspace files; running them, and
 * any account connection, happens elsewhere under approval.
 *
 * Each entry says whether it ships (`status`). `tools` names only tools whose executor a package exports
 * (`@omega/core`, `@omega/browser-tools-provider`, or the computer-use provider package, which is not published to npm in this release); a tool the entry
 * is meant to have that none exports in this release is in `plannedTools`, which a kit records and keeps from its agent.
 */

import { createAgentBlueprintFromSpec, resolveDefaultBuilderModel, type AgentBlueprint } from "./builder.js";
import {
  describeSandboxNetworkNoneHost,
  sandboxPolicyForNetworkNoneHost,
  type SandboxNetworkNoneHostReport
} from "./sandbox-network-host.js";
import type { AgentSpec, JsonObject, JsonValue, Modality, SandboxPolicy, ToolDefinition } from "./types.js";
import type { AgentWorkflow } from "./workflow.js";

/**
 * What a connector is: a messaging `channel`, a `tool`, a `model` route, an `automation`, a `realtime`
 * surface, the `workspace`, or an external `integration`.
 */
export type OmegaConnectorKind = "channel" | "tool" | "model" | "automation" | "realtime" | "workspace" | "integration";
/**
 * How a connector authenticates: `none`, `api_key`, `oauth`, `webhook_secret`, device `pairing`, a
 * `local_profile` on the user's machine, or a `service_account`.
 */
export type OmegaConnectorAuth = "none" | "api_key" | "oauth" | "webhook_secret" | "pairing" | "local_profile" | "service_account";
/** How much harm a connector's actions can do: `low`, `medium` or `high`. */
export type OmegaConnectorRisk = "low" | "medium" | "high";
/**
 * Which reference design a connector's shape was taken from. `omega` marks a connector native to Omega.
 */
export type OmegaConnectorSource =
  | "omega"
  | "personal-gateway-reference"
  | "local-operator-reference"
  | "model-agent-reference"
  | "workflow-automation-reference"
  | "realtime-room-framework"
  | "production-app-reference"
  | "skillpack-reference"
  | "personal-memory-reference"
  | "integration-reference"
  | "runtime-adapter-reference"
  | "methodology-reference"
  | "verification-reference"
  | "external-integration-reference";

/**
 * Whether a connector ships in a package:
 *
 * - `available`: every tool it names has an executor a package exports (or it names none, and adds only
 *   modalities, skills or a label to a kit).
 * - `partial`: part of it ships: some of its tools, or the library behind it without its agent tools.
 *   `plannedTools` lists what does not.
 * - `planned`: a declaration only. No package exports an executor for any tool it names, and nothing
 *   binds its id to working code in this release.
 */
export type OmegaConnectorStatus = "available" | "partial" | "planned";

/** One entry of `OMEGA_CONNECTOR_CATALOG`. */
export interface OmegaConnectorDefinition {
  /** Stable id, prefixed with the kind, such as `channel.webchat` or `tool.web-search`. */
  readonly id: string;
  /** Display name. */
  readonly name: string;
  /** What the connector is. */
  readonly kind: OmegaConnectorKind;
  /** Grouping label within the kind, such as `messaging`. */
  readonly category: string;
  /**
   * One sentence on what the connector does. `createPersonalAgentKit` lists it in the workspace
   * `AGENTS.md`.
   */
  readonly summary: string;
  /** Reference designs the connector follows. `listOmegaConnectors` can filter on one. */
  readonly sources: readonly OmegaConnectorSource[];
  /** Auth modes the connector supports. */
  readonly auth: readonly OmegaConnectorAuth[];
  /** Risk rating. */
  readonly risk: OmegaConnectorRisk;
  /** Whether the connector ships. See `OmegaConnectorStatus`. `listOmegaConnectors` can filter on it. */
  readonly status: OmegaConnectorStatus;
  /**
   * Modalities the connector carries. A kit's agent gets the union of its connectors' modalities, plus
   * `text`, `file` and `event`.
   */
  readonly modalities?: readonly Modality[];
  /**
   * Tool names the connector contributes, each with an executor that a package exports. A kit's agent gets
   * the union of its connectors' tools; registering the executors is up to you.
   */
  readonly tools?: readonly string[];
  /**
   * Tool names the connector is meant to contribute that no package in this release exports an executor for. A kit
   * records them in its metadata and `TOOLS.md`, and leaves them out of its agent's tools.
   */
  readonly plannedTools?: readonly string[];
  /** Skill names the connector contributes to a kit's agent. */
  readonly skills?: readonly string[];
  /** Environment variables the connector needs at run time, by name. */
  readonly requiredEnv?: readonly string[];
  /** Free-form tags. `listOmegaConnectors` can filter on one. */
  readonly tags?: readonly string[];
  /**
   * When this connector is fronted by a PRE-BUILT external MCP server, the id of the allowlisted server in the
   * MCP registry (`MCP_SERVER_CATALOG`, `mcp-registry.ts`). The P-11 mount path (`POST /os/mcp/connect`) uses it
   * to attach the real integration to an agent with one connect — the archetypal, market-neutral connector name
   * stays in product copy while the actual server is named only in the external-tool-setup allowlist. Absent for
   * a connector with no MCP backing (a native Omega tool, a channel, a model provider).
   */
  readonly mcpAllowlistId?: string;
}

/** Filter for `listOmegaConnectors`. Every field that is set must match. */
export interface OmegaConnectorFilter {
  /** Keep connectors of this kind. */
  readonly kind?: OmegaConnectorKind;
  /** Keep connectors with this status, such as `available`. */
  readonly status?: OmegaConnectorStatus;
  /** Keep connectors that list this source. */
  readonly source?: OmegaConnectorSource;
  /** Keep connectors that carry this tag. */
  readonly tag?: string;
  /** Keep only these ids. Unknown ids are ignored. */
  readonly ids?: readonly string[];
}

/**
 * A file `createPersonalAgentKit` proposes for the agent's workspace. The kit returns the content; it
 * does not write it.
 */
export interface OmegaWorkspaceBootstrapFile {
  /** Path relative to the workspace root, such as `AGENTS.md` or `memory/.gitkeep`. */
  readonly path: string;
  /** `markdown` for a `.md` file, `placeholder` otherwise. */
  readonly kind: "markdown" | "placeholder";
  /** The file's content. */
  readonly content: string;
  /**
   * Whether the workspace needs the file (the top-level Markdown files) or it only seeds a directory.
   */
  readonly required: boolean;
}

/** The workspace layout of a personal agent kit. */
export interface OmegaPersonalAgentWorkspace {
  /** Workspace root. Also the agent's sandbox root (mounted at `/workspace` where the sandbox is docker). */
  readonly root: string;
  /** `<root>/memory`. */
  readonly memoryPath: string;
  /** `<root>/skills`. */
  readonly skillsPath: string;
  /** `<root>/canvas`, for working artifacts and drafts. */
  readonly canvasPath: string;
  /** The files proposed for the workspace. */
  readonly bootstrapFiles: readonly OmegaWorkspaceBootstrapFile[];
}

/** Options for `createPersonalAgentKit`. Every field is optional. */
export interface OmegaPersonalAgentKitOptions {
  /**
   * Agent id, reduced to lowercase letters, digits and underscores.
   *
   * @default "personal-operator"
   */
  readonly id?: string;
  /**
   * Agent display name.
   *
   * @default "Personal Operator"
   */
  readonly name?: string;
  /** Agent description. A default describes the local-first kit. */
  readonly description?: string;
  /**
   * Agent instructions. The default asks for scoped memory, approval before external side effects, and
   * deterministic workflow steps.
   */
  readonly instructions?: string;
  /**
   * The agent's model id.
   *
   * @default resolveDefaultBuilderModel()
   */
  readonly model?: string;
  /** Environment used by {@link resolveDefaultBuilderModel} when `model` is omitted. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Connector ids to include. Every id must be in the catalog, or `createPersonalAgentKit` throws. The
   * default includes Desktop Control (`tool.desktop-control`, the `computer_*` tools); a list without
   * it leaves those tools out.
   *
   * @default OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS
   */
  readonly connectors?: readonly string[];
  /**
   * Workspace root directory.
   *
   * @default ".omega/workspaces/<id>"
   */
  readonly workspaceRoot?: string;
  /** Passed to the blueprint builder: whether the blueprint carries its default release gates. */
  readonly includeDefaultReleaseGates?: boolean;
  /** Passed to the blueprint builder: whether the blueprint carries a deployment section. */
  readonly includeDeployment?: boolean;
  /**
   * The host's answer for the agent's sandbox, a local one with `network: "none"`:
   * `describeSandboxNetworkNoneHost()`, the check `omega init` makes. Where a local sandbox cannot hold
   * `"none"` and Docker can, the agent gets the docker sandbox `sandboxPolicyForNetworkNoneHost` gives;
   * otherwise the local one, whose commands a refusing host refuses with a one-line fix. Never full network.
   * Unset, this host is asked (on Linux the namespace probe and, where it fails, Docker, once per process).
   */
  readonly networkNoneHost?: SandboxNetworkNoneHostReport;
  /**
   * Whether Desktop Control can run here: `describeDesktopControlHost()`. Used only when the connectors
   * include `tool.desktop-control`. Unset, the Docker answer in `networkNoneHost` is used where it has one;
   * otherwise this host's Docker is asked, once per process.
   */
  readonly desktopControlHost?: DesktopControlHostReport;
}

/** Everything `createPersonalAgentKit` produces. Nothing is written or started; with Desktop Control among the connectors it asks Docker (see `createPersonalAgentKit`). */
export interface OmegaPersonalAgentKit {
  /**
   * The agent spec: the connectors' tools, skills and modalities, user/agent/workspace/session memory,
   * candidate-mode learning, a sandbox rooted at the workspace with no network (local, or docker with image
   * `node:22-bookworm` where a local one cannot hold no network and Docker can), and `guardrails`
   * entries for external actions and secrets. The runtime stores `guardrails` on the spec but does not
   * enforce them. The connectors are recorded under `metadata.omegaConnectors`.
   */
  readonly agent: AgentSpec;
  /** The agent blueprint built from the spec. */
  readonly blueprint: AgentBlueprint;
  /**
   * A four-node workflow: a channel trigger, the agent step, a required approval step, and the reply to
   * the originating channel.
   */
  readonly workflow: AgentWorkflow;
  /** The resolved connector definitions, in the order given, without duplicates. */
  readonly connectors: readonly OmegaConnectorDefinition[];
  /** The workspace layout. */
  readonly workspace: OmegaPersonalAgentWorkspace;
  /** The same files as `workspace.bootstrapFiles`. */
  readonly bootstrapFiles: readonly OmegaWorkspaceBootstrapFile[];
  /**
   * `omega` CLI commands, in order, that validate, bundle, release and serve the kit once its files are
   * written.
   */
  readonly releaseCommands: readonly string[];
  /**
   * Whether Desktop Control can run on this host, present when the connectors include
   * `tool.desktop-control`. Where Docker does not answer, the kit still lists the connector and its nine
   * tools, and `summary` (also in `TOOLS.md`, `AGENTS.md` and `metadata.omegaPersonalKit.desktopControl`)
   * says Docker is needed for Desktop Control; register `createDesktopControlUnavailableTools(desktopControl)`
   * so that each call is refused with that reason.
   */
  readonly desktopControl?: DesktopControlHostReport;
  /**
   * The refusal tools a host registers so that a default kit never fails on an unknown `computer_*` name:
   * the nine tools of `createDesktopControlUnavailableTools(desktopControl)` where Desktop Control cannot run
   * here (no Docker answer, or the computer-use provider is not installed), else empty, because the host
   * registers the provider's real tools. Present when the connectors include `tool.desktop-control`.
   */
  readonly desktopControlTools?: readonly ToolDefinition[];
}

const gatewayReceiveTool = "gateway_receive";
const messageSendTool = "message_send";

const gatewayChannels = [
  ["channel.community-chat", "Community Chat", ["api_key", "oauth"]],
  ["channel.regional-work-chat", "Regional Work Chat", ["api_key"]],
  ["channel.workspace-chat", "Workspace Chat", ["service_account", "webhook_secret"]],
  ["channel.local-messenger", "Local Messenger", ["local_profile"]],
  ["channel.legacy-chat", "Legacy Chat", ["none"]],
  ["channel.mobile-chat", "Mobile Chat", ["api_key"]],
  ["channel.federated-chat", "Federated Chat", ["api_key", "local_profile"]],
  ["channel.team-chat", "Team Chat", ["api_key"]],
  ["channel.collaboration-chat", "Collaboration Chat", ["oauth", "webhook_secret"]],
  ["channel.self-hosted-talk", "Self-Hosted Talk", ["api_key"]],
  ["channel.decentralized-relay", "Decentralized Relay", ["local_profile"]],
  ["channel.regional-bot", "Regional Bot", ["api_key"]],
  ["channel.secure-signal", "Secure Signal", ["pairing", "local_profile"]],
  ["channel.approval-chat", "Approval Chat", ["oauth", "webhook_secret"]],
  ["channel.office-chat", "Office Chat", ["webhook_secret"]],
  ["channel.global-chat", "Global Chat", ["api_key"]],
  ["channel.local-social", "Local Social", ["local_profile"]],
  ["channel.streaming-chat", "Streaming Chat", ["oauth"]],
  ["channel.voice-call", "Voice Call", ["api_key"]],
  ["channel.webchat", "WebChat", ["none"]],
  ["channel.mobile-superapp", "Mobile Superapp", ["pairing", "local_profile"]],
  ["channel.business-messaging", "Business Messaging", ["api_key", "pairing"]],
  ["channel.assistant-inbox", "Assistant Inbox", ["local_profile"]],
  ["channel.regional-chat", "Regional Chat", ["api_key"]],
  ["channel.personal-regional-chat", "Personal Regional Chat", ["local_profile", "pairing"]]
] as const;

const operatorChannels = [
  ["channel.email", "Email", ["oauth", "api_key"]],
  ["channel.sms", "SMS", ["api_key"]],
  ["channel.home-automation", "Home Automation", ["api_key"]],
  ["channel.webhook", "Webhook/API", ["webhook_secret"]],
  ["channel.business-webhook", "Business Webhook", ["api_key"]],
  ["channel.local-mobile-relay", "Local Mobile Relay", ["local_profile"]]
] as const;

/**
 * The external SaaS integration surface a managed offering ships — the archetypal categories (PRODUCTIVITY,
 * DEV-TOOLS, CRM, TICKETING, DATA, STORAGE, OBSERVABILITY, CALENDAR/MAIL, messaging). Market-neutral names by
 * policy: where an archetype is fronted by a PRE-BUILT external MCP server, `mcpAllowlistId` points at the
 * allowlisted server in `mcp-registry.ts` (the only place the real product is named), so `POST /os/mcp/connect`
 * attaches the real integration to an agent with one connect. An entry without `mcpAllowlistId` declares an
 * account-connector surface meant for a personal-integrations controller (oauth/webhook), not an MCP mount; no
 * such controller ships in this release, so those entries are `planned`.
 */
interface ExternalIntegrationSpec {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly auth: readonly OmegaConnectorAuth[];
  readonly summary: string;
  readonly risk?: OmegaConnectorRisk;
  readonly mcpAllowlistId?: string;
  readonly tags?: readonly string[];
}

const externalIntegrations: readonly ExternalIntegrationSpec[] = [
  // PRODUCTIVITY / docs / notes
  {
    id: "integration.workspace-docs",
    name: "Workspace Docs",
    category: "productivity",
    auth: ["oauth", "service_account"],
    summary: "Collaborative documents: search, read, and draft account-scoped shared docs.",
    tags: ["docs", "productivity"]
  },
  {
    id: "integration.knowledge-base",
    name: "Knowledge Base",
    category: "productivity",
    auth: ["oauth", "api_key"],
    summary: "Team wiki and notes: search pages, read structured content, append reviewed notes.",
    tags: ["notes", "wiki", "productivity"]
  },
  {
    id: "integration.calendar",
    name: "Calendar",
    category: "productivity",
    auth: ["oauth"],
    summary: "External calendar: read availability and create or update events with approval.",
    tags: ["calendar", "productivity"]
  },
  {
    id: "integration.mailbox",
    name: "Mailbox",
    category: "productivity",
    auth: ["oauth"],
    summary: "External mailbox: read threads and send reviewed messages with approval.",
    tags: ["mail", "productivity"]
  },
  // DEV-TOOLS: code host, CI, issue tracker
  {
    id: "integration.code-host",
    name: "Code Host",
    category: "dev-tools",
    auth: ["oauth", "api_key"],
    summary: "Hosted git provider: repositories, issues, pull requests, and code search.",
    mcpAllowlistId: "github",
    tags: ["dev-tools", "code-host"]
  },
  {
    id: "integration.ci-pipeline",
    name: "CI Pipeline",
    category: "dev-tools",
    auth: ["api_key", "oauth"],
    summary: "Continuous integration: inspect pipelines, trigger builds, and read job logs.",
    tags: ["dev-tools", "ci"]
  },
  {
    id: "integration.issue-tracker",
    name: "Issue Tracker",
    category: "dev-tools",
    auth: ["oauth", "api_key"],
    summary: "Engineering issues and sprints: query, create, and transition work items.",
    tags: ["dev-tools", "issues"]
  },
  // CRM
  {
    id: "integration.crm",
    name: "CRM",
    category: "crm",
    auth: ["oauth", "api_key"],
    summary: "Customer records: contacts, accounts, deals, and pipeline stages.",
    tags: ["crm", "sales"]
  },
  // TICKETING / support
  {
    id: "integration.support-desk",
    name: "Support Desk",
    category: "ticketing",
    auth: ["oauth", "api_key"],
    summary: "Customer support tickets and conversations: read, comment, and resolve.",
    tags: ["ticketing", "support"]
  },
  // DATA: warehouse, spreadsheet
  {
    id: "integration.data-warehouse",
    name: "Data Warehouse",
    category: "data",
    auth: ["service_account", "api_key"],
    summary: "Read-only SQL over an analytics warehouse or operational relational database.",
    tags: ["data", "warehouse", "sql"]
  },
  {
    id: "integration.spreadsheet",
    name: "Spreadsheet",
    category: "data",
    auth: ["oauth", "service_account"],
    summary: "Tabular data: read ranges and append or update rows with approval.",
    tags: ["data", "spreadsheet"]
  },
  // STORAGE: drive
  {
    id: "integration.cloud-drive",
    name: "Cloud Drive",
    category: "storage",
    auth: ["oauth", "service_account"],
    summary: "Cloud file storage: search, read, and organize files and folders.",
    tags: ["storage", "drive"]
  },
  // OBSERVABILITY: errors, analytics
  {
    id: "integration.error-tracking",
    name: "Error Tracking",
    category: "observability",
    auth: ["api_key", "oauth"],
    summary: "Application errors: retrieve events, issues, and stack traces for triage.",
    risk: "medium",
    // No error-tracking server is in MCP_SERVER_CATALOG: the one it named (`sentry-remote`) signs in only
    // clients that register themselves, which the OSS CLI cannot do, so the shared catalog leaves it out
    // of the OSS registry. It is an account connector until one comes back.
    tags: ["observability", "errors"]
  },
  {
    id: "integration.product-analytics",
    name: "Product Analytics",
    category: "observability",
    auth: ["api_key"],
    summary: "Product usage: query events, funnels, and dashboards for insight.",
    risk: "medium",
    tags: ["observability", "analytics"]
  },
  // MESSAGING: external team workspace chat
  {
    id: "integration.team-messaging",
    name: "Team Messaging",
    category: "messaging",
    auth: ["oauth", "webhook_secret"],
    summary: "Team workspace chat: read channels and post approval-gated messages.",
    tags: ["messaging", "workspace-chat"]
  }
];

/**
 * Every connector Omega declares. The array is frozen.
 *
 * Look entries up with `getOmegaConnector`, filter them with `listOmegaConnectors`, or resolve a list
 * of ids with `resolveOmegaConnectors`.
 */
export const OMEGA_CONNECTOR_CATALOG: readonly OmegaConnectorDefinition[] = Object.freeze([
  ...gatewayChannels.map(([id, name, auth]) =>
    connector({
      id,
      name,
      kind: "channel",
      category: "messaging",
      summary: `${name} gateway channel for personal and team agents.`,
      sources: ["personal-gateway-reference"],
      auth,
      risk: "medium",
      modalities: channelModalities(id),
      // No `gateway_receive` or `message_send` executor ships, and nothing binds a channel id to a
      // messaging adapter: `@omega/gateway` carries real messages without these entries.
      plannedTools: [gatewayReceiveTool, messageSendTool],
      skills: ["gateway-routing", "conversation-continuity"],
      tags: ["gateway", "personal", "personal-gateway-reference"]
    })
  ),
  ...operatorChannels.map(([id, name, auth]) =>
    connector({
      id,
      name,
      kind: "channel",
      category: "messaging",
      summary: `${name} gateway channel for remote personal-agent operation.`,
      sources: ["local-operator-reference"],
      auth,
      risk: "medium",
      modalities: channelModalities(id),
      plannedTools: [gatewayReceiveTool, messageSendTool],
      skills: ["gateway-routing", "conversation-continuity"],
      tags: ["gateway", "personal", "local-operator-reference"]
    })
  ),
  connector({
    id: "tool.browser",
    name: "Browser",
    kind: "tool",
    category: "computer-use",
    summary: "Stateful browser automation with screenshots, login sessions, and evidence capture.",
    sources: ["personal-gateway-reference", "local-operator-reference", "model-agent-reference"],
    auth: ["none", "local_profile"],
    risk: "high",
    modalities: ["text", "image", "event"],
    tools: ["browser_open", "browser_click", "browser_type", "browser_fill_form", "browser_snapshot", "browser_dom_query", "browser_table_aggregate", "browser_read_record", "browser_links"],
    skills: ["browser-task-debugging"],
    tags: ["browser", "computer-use"]
  }),
  connector({
    id: "tool.web-search",
    name: "Web Search",
    kind: "tool",
    category: "research",
    summary: "Provider-neutral web search connector for Brave, Exa, Tavily, SearXNG, Perplexity, and equivalent backends.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["api_key", "none"],
    risk: "medium",
    modalities: ["text"],
    tools: ["web_search"],
    skills: ["source-triage"],
    tags: ["research", "search"]
  }),
  connector({
    id: "tool.web-fetch",
    name: "Web Fetch",
    kind: "tool",
    category: "research",
    summary: "Fetch, parse, and cite URLs with bounded network policy.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["none"],
    risk: "medium",
    modalities: ["text", "file"],
    tools: ["web_fetch", "web_fetch_many"],
    skills: ["citation-review"],
    tags: ["research", "fetch"]
  }),
  connector({
    id: "tool.files",
    name: "Files",
    kind: "tool",
    category: "workspace",
    summary: "Local workspace file search, read, write, diff, and attachment handling.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["local_profile"],
    risk: "high",
    modalities: ["text", "file", "event"],
    tools: ["file_list", "file_read", "file_write", "file_delete", "file_move"],
    // The CLI chat registers its own `file_search`; no package exports it, so here it is planned.
    plannedTools: ["file_search", "apply_patch"],
    skills: ["workspace-inspection"],
    tags: ["workspace", "local-first"]
  }),
  connector({
    id: "tool.terminal",
    name: "Terminal",
    kind: "tool",
    category: "computer-use",
    summary: "Terminal execution across local, container, SSH, and remote sandbox backends.",
    sources: ["local-operator-reference", "personal-gateway-reference", "omega"],
    auth: ["local_profile", "api_key"],
    risk: "high",
    modalities: ["text", "file", "event"],
    tools: ["terminal_exec"],
    plannedTools: ["terminal_read", "terminal_write", "terminal_list"],
    skills: ["repo-inspection", "test-driven-debugging"],
    tags: ["terminal", "sandbox"]
  }),
  connector({
    id: "tool.desktop-control",
    name: "Desktop Control",
    kind: "tool",
    category: "computer-use",
    summary: "Computer use: an agent operates a Linux desktop in a Docker container, not the host desktop, using screenshots, mouse and keyboard. Networking is off by default; desktop options can enable it. Each action passes a policy check and is added to a numbered session record; the policy can allow actions automatically or ask an approver. The computer-use provider package is not published to npm in this release.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["local_profile"],
    risk: "high",
    modalities: ["text", "image", "event"],
    tools: [
      "computer_screenshot",
      "computer_click",
      "computer_move",
      "computer_drag",
      "computer_type",
      "computer_key",
      "computer_scroll",
      "computer_wait",
      "computer_open_app"
    ],
    skills: ["computer-use-review"],
    tags: ["desktop", "computer-use", "permissioned"]
  }),
  connector({
    id: "tool.clipboard",
    name: "Clipboard",
    kind: "tool",
    category: "computer-use",
    summary: "Read and write user clipboard contents with explicit scoped approval.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["local_profile"],
    risk: "high",
    modalities: ["text", "event"],
    plannedTools: ["clipboard_read", "clipboard_write"],
    skills: ["permission-aware-computer-use"],
    tags: ["clipboard", "desktop", "permissioned"]
  }),
  connector({
    id: "tool.notifications",
    name: "Notifications",
    kind: "tool",
    category: "computer-use",
    summary: "Send local notifications and permission prompts for long-running personal agents.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["local_profile"],
    risk: "medium",
    modalities: ["text", "event"],
    plannedTools: ["notification_send", "permission_prompt"],
    skills: ["approval-aware-execution"],
    tags: ["notifications", "always-on", "permissioned"]
  }),
  connector({
    id: "tool.productivity",
    name: "Calendar, Mail, and Docs",
    kind: "tool",
    category: "productivity",
    summary: "Account-scoped calendar, mail, and document actions with reviewable reads and sends.",
    sources: ["personal-gateway-reference", "local-operator-reference", "production-app-reference", "omega"],
    auth: ["oauth", "api_key", "local_profile"],
    risk: "high",
    modalities: ["text", "file", "event"],
    plannedTools: ["calendar_read", "calendar_write", "mail_read", "mail_send", "document_read", "document_write"],
    skills: ["approval-aware-execution", "document-grounding"],
    tags: ["productivity", "account", "permissioned"]
  }),
  connector({
    id: "tool.media-capture",
    name: "Screen, Camera, and Audio Capture",
    kind: "tool",
    category: "multimodal",
    summary: "Permissioned local screen, camera, and audio capture for realtime and desktop agents.",
    sources: ["realtime-room-framework", "personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["local_profile"],
    risk: "high",
    modalities: ["image", "audio", "video", "event"],
    plannedTools: ["screen_snapshot", "screen_record", "camera_capture", "audio_record"],
    skills: ["voice-turn-taking", "computer-use-review"],
    tags: ["media", "capture", "permissioned"]
  }),
  connector({
    id: "tool.devices",
    name: "Devices and OS State",
    kind: "tool",
    category: "computer-use",
    summary: "Inspect and control approved user-level process, device, and OS state.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["local_profile"],
    risk: "high",
    modalities: ["text", "event"],
    plannedTools: ["process_list", "process_kill", "device_status", "device_control"],
    skills: ["permission-aware-computer-use"],
    tags: ["device", "process", "permissioned"]
  }),
  connector({
    id: "tool.code-execution",
    name: "Code Execution",
    kind: "tool",
    category: "computer-use",
    summary: "Script execution and data transforms inside a governed sandbox.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["none", "api_key"],
    risk: "high",
    modalities: ["text", "file", "event"],
    plannedTools: ["code_interpreter", "code_execute"],
    skills: ["data-quality-review"],
    tags: ["code", "sandbox"]
  }),
  connector({
    id: "tool.pdf",
    name: "PDF",
    kind: "tool",
    category: "documents",
    summary: "PDF extraction, chunking, citation, and document-grounded drafting.",
    sources: ["personal-gateway-reference", "omega"],
    auth: ["none"],
    risk: "medium",
    modalities: ["text", "file", "image"],
    tools: ["extract_pdf"],
    plannedTools: ["document_search"],
    skills: ["document-grounding"],
    tags: ["documents", "research"]
  }),
  connector({
    id: "tool.image-generation",
    name: "Image Generation",
    kind: "tool",
    category: "media",
    summary: "Image-generation provider adapter with artifact routing.",
    sources: ["personal-gateway-reference", "local-operator-reference"],
    auth: ["api_key"],
    risk: "medium",
    modalities: ["text", "image"],
    plannedTools: ["image_generate"],
    skills: ["media-briefing"],
    tags: ["media"]
  }),
  connector({
    id: "tool.video-generation",
    name: "Video Generation",
    kind: "tool",
    category: "media",
    summary: "Video-generation provider adapter with queued artifact delivery.",
    sources: ["personal-gateway-reference", "local-operator-reference"],
    auth: ["api_key"],
    risk: "medium",
    modalities: ["text", "video"],
    plannedTools: ["video_generate"],
    skills: ["media-briefing"],
    tags: ["media"]
  }),
  connector({
    id: "tool.music-generation",
    name: "Music Generation",
    kind: "tool",
    category: "media",
    summary: "Music and audio-generation provider adapter.",
    sources: ["personal-gateway-reference"],
    auth: ["api_key"],
    risk: "medium",
    modalities: ["text", "audio"],
    plannedTools: ["music_generate"],
    skills: ["media-briefing"],
    tags: ["media"]
  }),
  connector({
    id: "tool.tts",
    name: "Text to Speech",
    kind: "tool",
    category: "voice",
    summary: "Speech synthesis for voice channels and audio artifacts.",
    sources: ["personal-gateway-reference", "local-operator-reference", "realtime-room-framework"],
    auth: ["api_key"],
    risk: "medium",
    modalities: ["text", "audio"],
    plannedTools: ["text_to_speech"],
    skills: ["voice-delivery"],
    tags: ["voice", "audio"]
  }),
  connector({
    id: "tool.speech",
    name: "Speech",
    kind: "tool",
    category: "voice",
    summary: "Speech-to-text and voice memo transcription for gateway conversations.",
    sources: ["local-operator-reference", "realtime-room-framework", "omega"],
    auth: ["api_key"],
    risk: "medium",
    modalities: ["audio", "text"],
    plannedTools: ["speech_to_text"],
    skills: ["voice-turn-taking"],
    tags: ["voice", "audio"]
  }),
  connector({
    id: "tool.memory",
    name: "Memory",
    kind: "tool",
    category: "memory",
    summary: "Persistent user, agent, workspace, session, shared-block, graph, and procedural memory operations.",
    sources: ["personal-gateway-reference", "local-operator-reference", "personal-memory-reference", "integration-reference", "omega"],
    auth: ["local_profile", "api_key"],
    risk: "medium",
    modalities: ["text", "event"],
    tools: ["memory_remember", "memory_search"],
    plannedTools: ["memory_promote", "memory_graph_query", "memory_snapshot", "memory_diff"],
    skills: ["preference-learning", "memory-review", "brain-first-recall", "memory-version-review"],
    tags: ["memory", "learning", "graph", "shared"]
  }),
  connector({
    id: "tool.skills",
    name: "Skills",
    kind: "tool",
    category: "skills",
    summary: "Skill folder, skill registry, capability-pack import, validation, and promotion surface for procedural memory.",
    sources: ["personal-gateway-reference", "local-operator-reference", "skillpack-reference", "personal-memory-reference", "methodology-reference", "verification-reference", "omega"],
    auth: ["local_profile"],
    risk: "medium",
    modalities: ["text", "file", "event"],
    plannedTools: ["skill_list", "skill_read", "skill_propose", "skillpack_import", "skillpack_doctor", "skillpack_eval"],
    skills: ["skill-authoring", "skill-routing", "skillpack-governance"],
    tags: ["skills", "learning", "capability-pack"]
  }),
  connector({
    id: "tool.capability-packs",
    name: "Capability Packs",
    kind: "tool",
    category: "skills",
    summary:
      "External capability packs normalized into governed Omega skills with provenance, review gates, and rollback.",
    sources: ["skillpack-reference", "personal-memory-reference", "verification-reference", "methodology-reference", "local-operator-reference", "personal-gateway-reference", "omega"],
    auth: ["local_profile"],
    risk: "medium",
    modalities: ["text", "file", "event"],
    plannedTools: [
      "skillpack_list",
      "skillpack_import",
      "skillpack_reference",
      "skillpack_scaffold",
      "skillpack_diff",
      "skillpack_doctor",
      "skillpack_eval",
      "skillpack_rollback"
    ],
    skills: [
      "skill-authoring",
      "skill-routing",
      "skillpack-governance",
      "verification-before-completion",
      "systematic-debugging"
    ],
    tags: ["skills", "capability-pack", "governed-import", "marketplace"]
  }),
  connector({
    id: "tool.personal-brain",
    name: "Personal Brain",
    kind: "tool",
    category: "memory",
    summary:
      "Personal knowledge graph with hybrid recall, typed memory links, reviewable edits, and replayable memory evals.",
    sources: ["personal-memory-reference", "integration-reference", "local-operator-reference", "omega"],
    auth: ["local_profile", "api_key"],
    risk: "medium",
    modalities: ["text", "file", "event"],
    tools: ["memory_search"],
    plannedTools: [
      "memory_graph_query",
      "memory_link",
      "memory_capture",
      "memory_doctor",
      "memory_eval_replay",
      "context_version_diff"
    ],
    skills: ["brain-first-recall", "memory-review", "citation-review", "memory-version-review"],
    tags: ["memory", "brain", "graph", "context-versioning"]
  }),
  connector({
    id: "tool.subagents",
    name: "Subagents",
    kind: "tool",
    category: "multi-agent",
    summary: "Spawn isolated subagents for delegated workstreams with bounded context and evidence return.",
    sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
    auth: ["none"],
    risk: "high",
    modalities: ["text", "file", "event"],
    tools: ["subagent_spawn", "subagent_result"],
    skills: ["parallel-delegation"],
    tags: ["multi-agent"]
  }),
  connector({
    id: "automation.agent-methodology",
    name: "Agent Methodology",
    kind: "automation",
    category: "agent-methodology",
    summary:
      "Planning, TDD, verification, subagent review, and finish gates for disciplined agent work.",
    sources: ["verification-reference", "methodology-reference", "skillpack-reference", "personal-memory-reference", "local-operator-reference", "omega"],
    auth: ["none"],
    risk: "low",
    modalities: ["text", "file", "event"],
    tools: ["subagent_spawn"],
    plannedTools: ["plan_create", "implementation_slice_define", "verification_gate", "code_review_request"],
    skills: ["think-before-coding", "test-driven-development", "systematic-debugging", "subagent-driven-development", "goal-driven-execution"],
    tags: ["methodology", "review", "verification", "subagent"]
  }),
  connector({
    id: "tool.mcp",
    name: "MCP",
    kind: "tool",
    category: "tools",
    summary: "Model Context Protocol client and server registry: connect a server and import its tools under the server's own names.",
    sources: ["personal-gateway-reference", "local-operator-reference", "model-agent-reference", "omega"],
    auth: ["api_key", "oauth", "local_profile"],
    risk: "high",
    modalities: ["text", "file", "event"],
    // No fixed tool names: a connected server's tools are imported under the names the server gives them.
    skills: ["tool-protocol-triage"],
    tags: ["mcp", "tools"]
  }),
  connector({
    id: "tool.scheduled-tasks",
    name: "Scheduled Tasks",
    kind: "automation",
    category: "scheduling",
    summary: "Cron-like natural-language schedules that deliver results back to selected channels.",
    sources: ["local-operator-reference", "workflow-automation-reference", "omega"],
    auth: ["none"],
    risk: "high",
    modalities: ["text", "event"],
    // The CLI chat registers its own `schedule_task`, bound to the chat's scheduler; no package exports it.
    plannedTools: ["schedule_task", "list_tasks", "cancel_task"],
    skills: ["daily-briefing", "recurring-automation"],
    tags: ["scheduler", "automation"]
  }),
  connector({
    id: "tool.message-send",
    name: "Message Send",
    kind: "automation",
    category: "gateway",
    summary: "Approval-aware outbound delivery to configured channels.",
    sources: ["personal-gateway-reference", "local-operator-reference", "workflow-automation-reference", "omega"],
    auth: ["api_key", "oauth", "webhook_secret"],
    risk: "high",
    modalities: ["text", "image", "audio", "file", "event"],
    plannedTools: [messageSendTool],
    skills: ["approval-aware-execution"],
    tags: ["gateway", "side-effect"]
  }),
  connector({
    id: "automation.webhook-trigger",
    name: "Webhook Trigger",
    kind: "automation",
    category: "builder",
    summary: "Webhook entrypoint node for event-driven workflows.",
    sources: ["workflow-automation-reference", "omega"],
    auth: ["webhook_secret"],
    risk: "high",
    modalities: ["event", "text"],
    plannedTools: ["webhook_receive"],
    skills: ["event-routing"],
    tags: ["workflow", "trigger"]
  }),
  connector({
    id: "automation.approval",
    name: "Approval",
    kind: "automation",
    category: "builder",
    summary: "Human or policy approval node contract for risky workflow actions.",
    sources: ["workflow-automation-reference", "model-agent-reference", "omega"],
    auth: ["none"],
    risk: "low",
    // The workflow approval node and a run's `approveTool` gate ship; an `approval_request` tool does not.
    status: "partial",
    modalities: ["text", "event"],
    plannedTools: ["approval_request"],
    skills: ["approval-aware-execution"],
    tags: ["workflow", "approval"]
  }),
  connector({
    id: "automation.schedule",
    name: "Schedule Trigger",
    kind: "automation",
    category: "builder",
    summary: "Timer and recurrence trigger for unattended personal workflows.",
    sources: ["workflow-automation-reference", "local-operator-reference", "omega"],
    auth: ["none"],
    risk: "medium",
    modalities: ["event"],
    plannedTools: ["schedule_task"],
    skills: ["recurring-automation"],
    tags: ["workflow", "scheduler"]
  }),
  connector({
    id: "automation.personal-integrations",
    name: "Personal Integrations",
    kind: "automation",
    category: "integrations",
    summary:
      "Integration controller for declared account connectors, channel controllers, auto-fetch plans, and reviewable event ingestion.",
    sources: ["integration-reference", "personal-gateway-reference", "local-operator-reference", "workflow-automation-reference", "omega"],
    auth: ["oauth", "api_key", "local_profile", "webhook_secret"],
    risk: "high",
    modalities: ["text", "file", "event"],
    plannedTools: ["integration_list", "integration_connect", "integration_fetch", "integration_doctor", "event_ingest", "event_route"],
    skills: ["gateway-routing", "conversation-continuity", "recurring-automation", "approval-aware-execution"],
    tags: ["integrations", "event-bus", "auto-fetch", "personal", "approval-required"]
  }),
  connector({
    id: "automation.runtime-bridge",
    name: "Runtime Bridge",
    kind: "automation",
    category: "runtime-bridge",
    summary:
      "Neutral external runtime bridge for agent, workflow, realtime, UI, and tool runtimes with capability mapping, trace export, eval evidence, and rollback gates.",
    sources: ["runtime-adapter-reference", "model-agent-reference", "realtime-room-framework", "verification-reference", "omega"],
    auth: ["api_key", "oauth", "service_account", "local_profile"],
    risk: "high",
    modalities: ["text", "image", "audio", "video", "file", "event"],
    plannedTools: ["runtime_bridge_invoke", "runtime_bridge_trace", "runtime_bridge_checkpoint"],
    skills: ["adapter-bridge-governance", "protocol-normalization", "runtime-evidence-review"],
    tags: ["runtime", "adapter", "bridge", "interop", "evidence-gated"]
  }),
  connector({
    id: "realtime.room",
    name: "Realtime Room",
    kind: "realtime",
    category: "voice-video",
    summary: "Room transport adapter for browser media, telephony, and low-latency turn events.",
    sources: ["realtime-room-framework", "omega"],
    auth: ["api_key"],
    risk: "high",
    // `@omega/realtime-room-provider` and `@omega/realtime-telephony-provider` ship; the agent tools do not.
    status: "partial",
    modalities: ["text", "audio", "video", "event"],
    plannedTools: ["realtime_session", "handoff_to_human"],
    skills: ["voice-turn-taking", "call-summary"],
    tags: ["room", "realtime", "voice"]
  }),
  connector({
    id: "realtime.webrtc",
    name: "WebRTC",
    kind: "realtime",
    category: "voice-video",
    summary: "Browser-native realtime media transport adapter.",
    sources: ["realtime-room-framework", "model-agent-reference", "omega"],
    auth: ["webhook_secret", "api_key"],
    risk: "high",
    // `@omega/realtime-web-provider` ships; the agent tool does not.
    status: "partial",
    modalities: ["text", "audio", "video", "event"],
    plannedTools: ["realtime_session"],
    skills: ["voice-turn-taking"],
    tags: ["realtime", "browser"]
  }),
  connector({
    id: "model.chat-completions",
    name: "Chat Completions Compatible",
    kind: "model",
    category: "model-provider",
    summary: "chat-completions-compatible model endpoint that can route hosted and self-hosted providers.",
    sources: ["model-agent-reference", "local-operator-reference", "personal-gateway-reference", "omega"],
    auth: ["api_key"],
    risk: "medium",
    modalities: ["text", "image", "audio", "file"],
    tags: ["model", "provider"]
  }),
  ...([
    ["model.hosted-primary", "Hosted Primary"],
    ["model.hosted-safety", "Hosted Safety"],
    ["model.hosted-search", "Hosted Search"],
    ["model.routing-proxy", "Routing Proxy"],
    ["model.local-daemon", "Local Daemon"],
    ["model.local-studio", "Local Studio"],
    ["model.fast-inference", "Fast Inference"],
    ["model.enterprise-foundation", "Enterprise Foundation"],
    ["model.enterprise-cloud", "Enterprise Cloud"],
    ["model.reasoning-specialist", "Reasoning Specialist"],
    ["model.multilingual-specialist", "Multilingual Specialist"],
    ["model.research-lab", "Research Lab"],
    ["model.ensemble", "Ensemble"],
    ["model.serverless-inference", "Serverless Inference"],
    ["model.lightweight-router", "Lightweight Router"]
  ] as const).map(([id, name]) =>
    connector({
      id,
      name,
      kind: "model",
      category: "model-provider",
      summary: `${name} model route. The agent's model string (vendor:model) picks the provider; this entry adds only the route's modalities to a kit.`,
      sources: ["personal-gateway-reference", "local-operator-reference", "omega"],
      auth: id === "model.local-daemon" || id === "model.local-studio" ? ["local_profile", "none"] : ["api_key"],
      risk: "medium",
      modalities: ["text", "image", "file"],
      tags: ["model", "provider"]
    })
  ),
  ...externalIntegrations.map((spec) =>
    connector({
      id: spec.id,
      name: spec.name,
      kind: "integration",
      category: spec.category,
      summary: spec.summary,
      sources: ["external-integration-reference", "integration-reference", "omega"],
      auth: spec.auth,
      risk: spec.risk ?? "high",
      modalities: ["text", "file", "event"],
      // MCP-backed archetypes mount the server's own tools on connect, under the names the server gives them,
      // so they name no fixed tools. Account-connector archetypes are planned: the personal-integrations
      // controller their tools would run through does not ship.
      ...(spec.mcpAllowlistId !== undefined ? {} : { plannedTools: ["integration_fetch", "integration_action"] }),
      skills: ["approval-aware-execution", "citation-review"],
      tags: [
        "integration",
        "external",
        ...(spec.mcpAllowlistId !== undefined ? ["external-mcp", "connectable"] : ["account-connector"]),
        ...(spec.tags ?? [])
      ],
      ...(spec.mcpAllowlistId !== undefined ? { mcpAllowlistId: spec.mcpAllowlistId } : {})
    })
  ),
  connector({
    id: "workspace.local-first",
    name: "Local Workspace",
    kind: "workspace",
    category: "workspace",
    summary: "Local workspace with prompt files, memory, skills, integration manifests, and canvas folders.",
    sources: ["personal-gateway-reference", "local-operator-reference", "personal-memory-reference", "skillpack-reference", "verification-reference", "methodology-reference", "integration-reference", "omega"],
    auth: ["local_profile"],
    risk: "medium",
    modalities: ["text", "file", "event"],
    tools: ["memory_search"],
    plannedTools: ["file_search", "skill_list", "skillpack_list", "memory_graph_query"],
    skills: ["workspace-inspection", "skillpack-governance", "brain-first-recall"],
    tags: ["workspace", "local-first", "capability-pack"]
  })
]);

const connectorById = new Map(OMEGA_CONNECTOR_CATALOG.map((item) => [item.id, item]));

/** Ids of the gateway messaging channels in the catalog, in catalog order. */
export const OMEGA_GATEWAY_CHANNEL_CONNECTOR_IDS: readonly string[] = Object.freeze(gatewayChannels.map(([id]) => id));
/**
 * Connector ids `createPersonalAgentKit` uses when `connectors` is not given: a few channels, the local
 * tools, memory, skills, scheduling, approval, a realtime room, a chat-completions model route and the
 * local-first workspace, and Desktop Control (`tool.desktop-control`): its nine high-risk `computer_*`
 * tools act on a desktop in a Docker container, each call decided by the computer-use policy. Where Docker
 * does not answer, the kit keeps them and its `desktopControl` status says Docker is needed.
 */
export const OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS: readonly string[] = Object.freeze([
  "channel.webchat",
  "channel.global-chat",
  "channel.community-chat",
  "channel.approval-chat",
  "channel.voice-call",
  "tool.web-search",
  "tool.web-fetch",
  "tool.browser",
  "tool.files",
  "tool.terminal",
  "tool.desktop-control",
  "tool.clipboard",
  "tool.notifications",
  "tool.productivity",
  "tool.media-capture",
  "tool.devices",
  "tool.memory",
  "tool.skills",
  "tool.capability-packs",
  "tool.personal-brain",
  "automation.agent-methodology",
  "tool.scheduled-tasks",
  "tool.message-send",
  "automation.personal-integrations",
  "automation.runtime-bridge",
  "automation.approval",
  "automation.schedule",
  "realtime.room",
  "model.chat-completions",
  "workspace.local-first"
]);

/**
 * Lists catalog entries that match a filter.
 *
 * @param filter - Kind, status, source, tag and id constraints; all that are set must match. Defaults to
 * none.
 * @returns The matching entries, in catalog order.
 */
export function listOmegaConnectors(filter: OmegaConnectorFilter = {}): readonly OmegaConnectorDefinition[] {
  const ids = filter.ids === undefined ? undefined : new Set(filter.ids);
  return OMEGA_CONNECTOR_CATALOG.filter((connectorDefinition) => {
    if (ids !== undefined && !ids.has(connectorDefinition.id)) {
      return false;
    }
    if (filter.kind !== undefined && connectorDefinition.kind !== filter.kind) {
      return false;
    }
    if (filter.status !== undefined && connectorDefinition.status !== filter.status) {
      return false;
    }
    if (filter.source !== undefined && !connectorDefinition.sources.includes(filter.source)) {
      return false;
    }
    if (filter.tag !== undefined && !(connectorDefinition.tags ?? []).includes(filter.tag)) {
      return false;
    }
    return true;
  });
}

/**
 * Looks up one connector by id.
 *
 * @param id - A connector id, such as `channel.webchat`.
 * @returns The entry, or `undefined` when the id is not in the catalog.
 */
export function getOmegaConnector(id: string): OmegaConnectorDefinition | undefined {
  return connectorById.get(id);
}

/**
 * Resolves a list of connector ids to their entries. Ids are trimmed, blanks dropped and duplicates
 * removed, keeping first-seen order.
 *
 * @param ids - Connector ids.
 * @returns The entries, in the order given.
 * @throws Error - "Unknown Omega connector: <id>" (or "connectors: <ids>") when any id is not in the
 * catalog.
 */
export function resolveOmegaConnectors(ids: readonly string[]): readonly OmegaConnectorDefinition[] {
  const uniqueIds = uniqueStrings(ids);
  const missing = uniqueIds.filter((id) => !connectorById.has(id));
  if (missing.length > 0) {
    throw new Error(`Unknown Omega connector${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
  }
  return uniqueIds.map((id) => connectorById.get(id)!);
}

/** The kit's local sandbox with no network, moved to the docker sandbox that holds it where the host says Docker can. */
function personalKitSandbox(workspaceRoot: string, host: SandboxNetworkNoneHostReport | undefined): SandboxPolicy {
  const local: SandboxPolicy = { mode: "local", root: workspaceRoot, network: "none", timeoutMs: 60000 };
  return sandboxPolicyForNetworkNoneHost(local, host ?? describeSandboxNetworkNoneHost());
}

/**
 * Builds a local-first personal agent from catalog connectors: the agent spec, its blueprint, a
 * workflow, the workspace layout with proposed bootstrap files (`AGENTS.md`, `USER.md`, `MEMORY.md` and
 * others), and the CLI commands that release it. It writes no files and connects no accounts.
 *
 * Its sandbox has no network. Where a local sandbox cannot hold that on this host (Ubuntu 24.04's default,
 * Windows) and Docker can, it is a docker sandbox with `network: "none"`, as `omega init` writes; otherwise a
 * local one. Unless `networkNoneHost` is given, this asks the host: on Linux the namespace probe and, where it
 * fails, Docker, once per process. With `tool.desktop-control` among the connectors (the default), it also asks
 * Docker (`docker version`, `docker info`, once per process) unless `desktopControlHost` is given or
 * `networkNoneHost` carries a Docker answer.
 *
 * @param options - Agent identity, model, connectors, workspace root and the host's answer. All optional.
 * @returns The kit.
 * @throws Error - When a connector id is not in the catalog.
 */
export function createPersonalAgentKit(options: OmegaPersonalAgentKitOptions = {}): OmegaPersonalAgentKit {
  const id = sanitizeId(options.id ?? "personal-operator");
  const name = options.name ?? "Personal Operator";
  const workspaceRoot = options.workspaceRoot ?? `.omega/workspaces/${id}`;
  const connectors = resolveOmegaConnectors(options.connectors ?? OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS);
  const connectorIds = connectors.map((item) => item.id);
  const channelConnectors = connectors.filter((item) => item.kind === "channel");
  const tools = uniqueStrings(connectors.flatMap((item) => item.tools ?? []));
  const skills = uniqueStrings([
    "daily-briefing",
    "preference-learning",
    "approval-aware-execution",
    ...connectors.flatMap((item) => item.skills ?? [])
  ]);
  const modalities = uniqueModalities(["text", "file", "event", ...connectors.flatMap((item) => item.modalities ?? [])]);
  const desktopControl = connectorIds.includes("tool.desktop-control")
    ? options.desktopControlHost ?? desktopControlStatus(options.networkNoneHost)
    : undefined;
  const bootstrapFiles = createWorkspaceBootstrapFiles(name, workspaceRoot, connectors, desktopControl);
  const workspace: OmegaPersonalAgentWorkspace = {
    root: workspaceRoot,
    memoryPath: `${workspaceRoot}/memory`,
    skillsPath: `${workspaceRoot}/skills`,
    canvasPath: `${workspaceRoot}/canvas`,
    bootstrapFiles
  };

  const agent: AgentSpec = {
    id,
    name,
    instructions:
      options.instructions ??
      [
        `Operate as ${name}, a local-first personal agent.`,
        "Keep user preferences, recurring procedures, and channel context scoped to user, agent, workspace, and session memory.",
        "Use tools only when their result is needed, and approval gates before external side effects.",
        "Prefer deterministic workflow steps for routing, approvals, and final delivery.",
        "Keep workspace files, skills, memory, and canvas artifacts reviewable."
      ].join(" "),
    model: options.model ?? resolveDefaultBuilderModel(options.env),
    description: options.description ?? "Local-first personal agent kit with tools, skills, memory, and an approval workflow.",
    modalities,
    tools,
    skills,
    memory: {
      enabled: true,
      scopes: ["user", "agent", "workspace", "session"],
      kinds: ["semantic", "procedural", "preference", "episodic"],
      topK: 12,
      contextBudget: 2000,
      writeUserMessages: true,
      writeAssistantMessages: true,
      tags: ["personal", "local-first", "gateway"]
    },
    learning: {
      mode: "candidate",
      minConfidence: 0.82,
      promoteAfter: 3,
      scopes: ["user", "agent", "workspace"],
      reviewRequiredFor: ["preference", "procedure", "safety", "external-action", "skill"]
    },
    sandbox: personalKitSandbox(workspaceRoot, options.networkNoneHost),
    guardrails: [
      {
        id: "approval-for-external-actions",
        description: "Require explicit approval before sending, deleting, buying, scheduling, calling APIs with side effects, or changing user data.",
        severity: "warn"
      },
      {
        id: "local-secret-boundary",
        description: "Never reveal credentials, raw tokens, private keys, pairing codes, or hidden profile files.",
        severity: "block", builtin: "secrets"
      },
      {
        id: "bounded-automation",
        description: "Recurring tasks must declare schedule, destination channel, stopping condition, and owner-visible output.",
        severity: "warn"
      },
      {
        id: "capability-pack-activation-gates",
        description:
          "External capability packs may be discovered by default, but activation requires manifest normalization, pinned source version, provenance check, permission diff, memory seed diff, doctor/eval pass, and rollback ref.",
        severity: "warn"
      },
      {
        id: "integration-activation-gates",
        description:
          "Personal integrations are declared by default; connecting accounts, polling, writing memory, sending messages, or changing remote state requires explicit scoped approval.",
        severity: "warn"
      },
      {
        id: "runtime-bridge-activation-gates",
        description:
          "External runtime bridges may be declared by default, but invocation requires capability mapping, credential and secret readiness, trace export, eval evidence, rollback proof, and scoped policy review.",
        severity: "warn"
      },
      {
        id: "pack-memory-isolation",
        description:
          "Capability-pack memory seeds must stay pack-scoped and reversible until reviewed for shared user, agent, workspace, or global memory promotion.",
        severity: "warn"
      }
    ],
    metadata: {
      omegaConnectors: connectors.map(connectorToMetadata),
      omegaPersonalKit: {
        profile: "local-first-personal-agent",
        workspaceRoot,
        channelConnectorIds: channelConnectors.map((item) => item.id),
        connectorIds,
        referenceSources: [
          "personal-gateway-reference",
          "local-operator-reference",
          "model-agent-reference",
          "workflow-automation-reference",
          "realtime-room-framework",
          "skillpack-reference",
          "personal-memory-reference",
          "integration-reference",
          "runtime-adapter-reference",
          "methodology-reference",
          "verification-reference"
        ],
        capabilityPackPolicy: {
          defaultMode: "discover_review_only",
          activation: "explicit_policy_gate_required",
          requiredGates: [
            "manifest_normalized",
            "source_version_pinned",
            "provenance_verified_or_trusted_local",
            "permission_diff_reviewed",
            "memory_seed_diff_reviewed",
            "doctor_passed",
            "eval_passed",
            "rollback_ref_recorded"
          ],
          memorySeedScope: "pack_scoped_until_reviewed",
          installTransaction: "atomic_with_rollback"
        },
        integrationPolicy: {
          defaultMode: "declared_only",
          activation: "explicit_scoped_approval_required",
          sideEffects: "blocked_until_grant",
          memoryWrites: "review_required",
          pollingOrWebhookCadence: "declared_before_enablement"
        },
        runtimeBridgePolicy: {
          defaultMode: "declared_only",
          activation: "capability_and_evidence_gate_required",
          requiredGates: [
            "capabilities_mapped",
            "protocols_mapped",
            "credentials_resolved",
            "secrets_resolved",
            "trace_export_ready",
            "eval_evidence_ready",
            "rollback_ref_recorded"
          ],
          omegaOwnsState: true
        },
        bootstrapFiles: bootstrapFiles.map((file) => file.path),
        ...(desktopControl !== undefined ? { desktopControl: desktopControlToMetadata(desktopControl) } : {})
      }
    }
	  };
	
	  const blueprint = createAgentBlueprintFromSpec(agent, {
    id: `${id}-personal-blueprint`,
    name: `${name} personal stack`,
    ...(options.includeDefaultReleaseGates !== undefined ? { includeDefaultReleaseGates: options.includeDefaultReleaseGates } : {}),
    ...(options.includeDeployment !== undefined ? { includeDeployment: options.includeDeployment } : {})
  });
  const workflow = createPersonalAgentWorkflow(agent, connectorIds, channelConnectors.map((item) => item.id));
  const frameworkDir = `.omega/framework/${agent.id}`;
  const frameworkManifestPath = `${frameworkDir}/omega.framework.json`;
  return {
    agent,
    blueprint,
    workflow,
    connectors,
    workspace,
    bootstrapFiles,
    ...(desktopControl !== undefined ? { desktopControl, desktopControlTools: desktopControl.available ? [] : createDesktopControlUnavailableTools(desktopControl) } : {}),
    releaseCommands: [
      "omega validate --spec omega.agent.json",
      "omega blueprint compile omega.blueprint.json --out omega.agent.json --json",
      "omega workflow validate omega.workflow.json --json",
      "omega workflow run omega.workflow.json --input \"hello\" --stream --json",
      `omega framework bundle --spec omega.agent.json --workflow omega.workflow.json --out-dir ${frameworkDir} --json`,
      `omega framework check ${frameworkManifestPath} --json`,
      `omega framework commands ${frameworkManifestPath} --script`,
      `omega framework status ${frameworkManifestPath} --json`,
      "omega release create --spec omega.agent.json --policy development --store .omega/releases.json --json",
      "omega serve --spec omega.agent.json --run-store .omega/runs.json"
    ]
  };
}

/** A catalog entry as written: `status` may be left out, and is then derived from `tools` and `plannedTools`. */
type OmegaConnectorEntry = Omit<OmegaConnectorDefinition, "status"> & { readonly status?: OmegaConnectorStatus };

function connector(definition: OmegaConnectorEntry): OmegaConnectorDefinition {
  const planned = definition.plannedTools ?? [];
  const status: OmegaConnectorStatus =
    definition.status ?? (planned.length === 0 ? "available" : (definition.tools ?? []).length > 0 ? "partial" : "planned");
  return {
    ...definition,
    status,
    sources: Object.freeze([...definition.sources]),
    auth: Object.freeze([...definition.auth]),
    ...(definition.modalities !== undefined ? { modalities: Object.freeze([...definition.modalities]) } : {}),
    ...(definition.tools !== undefined ? { tools: Object.freeze([...definition.tools]) } : {}),
    ...(definition.plannedTools !== undefined ? { plannedTools: Object.freeze([...definition.plannedTools]) } : {}),
    ...(definition.skills !== undefined ? { skills: Object.freeze([...definition.skills]) } : {}),
    ...(definition.requiredEnv !== undefined ? { requiredEnv: Object.freeze([...definition.requiredEnv]) } : {}),
    ...(definition.tags !== undefined ? { tags: Object.freeze([...definition.tags]) } : {})
  };
}

function channelModalities(id: string): readonly Modality[] {
  if (id === "channel.voice-call") {
    return ["text", "audio", "event"];
  }
  if (id === "channel.webchat" || id === "channel.community-chat" || id === "channel.global-chat" || id === "channel.approval-chat" || id === "channel.business-messaging") {
    return ["text", "image", "audio", "file", "event"];
  }
  return ["text", "file", "event"];
}

function createPersonalAgentWorkflow(agent: AgentSpec, connectorIds: readonly string[], channelConnectorIds: readonly string[]): AgentWorkflow {
  return {
    id: `${sanitizeId(agent.id)}-personal-workflow`,
    name: `${agent.name} personal workflow`,
    description: "Gateway trigger, governed agent turn, approval gate, and channel reply.",
    entryNodeIds: ["channel_trigger"],
    outputNodeId: "reply",
    nodes: [
      {
        id: "channel_trigger",
        kind: "input",
        label: "Channel trigger",
        description: "Message, voice, schedule, webhook, or local workspace event.",
        config: {
          connectorIds: [...channelConnectorIds],
          accepts: ["message.created", "voice.turn", "schedule.tick", "webhook.received", "workspace.event"]
        }
      },
      {
        id: "agent",
        kind: "agent",
        label: agent.name,
        description: "Personal operator runtime step.",
        config: {
          agent: agentSpecToJson(agent),
          connectorIds: [...connectorIds]
        }
      },
      {
        id: "approval",
        kind: "approval",
        label: "Side-effect approval",
        description: "Human or policy gate before outbound or irreversible actions.",
        config: {
          approvalId: "personal-side-effect",
          reason: "Approve external sends, writes, schedules, purchases, deletions, or account changes.",
          required: true,
          connectorIds: [...channelConnectorIds]
        }
      },
      {
        id: "reply",
        kind: "output",
        label: "Connector reply",
        description: "Final response routed back to the originating channel.",
        config: {
          inputFrom: "nodes.agent",
          connectorIds: [...channelConnectorIds]
        }
      }
    ],
    edges: [
      { id: "trigger-agent", source: "channel_trigger", target: "agent", kind: "next" },
      { id: "agent-approval", source: "agent", target: "approval", kind: "next" },
      { id: "approval-reply", source: "approval", target: "reply", kind: "next" }
    ],
    metadata: {
      source: "omega-personal-agent-kit",
      agentId: agent.id,
      connectorIds: [...connectorIds],
      channelConnectorIds: [...channelConnectorIds]
    }
  };
}

function createWorkspaceBootstrapFiles(
  agentName: string,
  workspaceRoot: string,
  connectors: readonly OmegaConnectorDefinition[],
  desktopControl?: DesktopControlHostReport
): readonly OmegaWorkspaceBootstrapFile[] {
  const desktopRefusal = desktopControl !== undefined && !desktopControl.available ? desktopControl.summary : undefined;
  const connectorLines = connectors
    .map((item) => `- ${item.id}${item.id === "tool.desktop-control" && desktopRefusal !== undefined ? ` (${desktopRefusal})` : statusNote(item)}: ${item.summary}`)
    .join("\n");
  const shippedTools = uniqueStrings(connectors.flatMap((item) => item.tools ?? []));
  const plannedTools = uniqueStrings(connectors.flatMap((item) => item.plannedTools ?? [])).filter((tool) => !shippedTools.includes(tool));
  const toolLines = shippedTools.length > 0 ? shippedTools.map((tool) => `- ${tool}`).join("\n") : "None.";
  const plannedSection = plannedTools.length > 0
    ? `\n## Planned (no package in this release exports an executor for these)\n\n${plannedTools.map((tool) => `- ${tool}`).join("\n")}\n`
    : "";
  return [
    file("AGENTS.md", `# ${agentName}\n\nSource of truth for this personal Omega agent workspace.\n\n## Connectors\n\n${connectorLines}\n`, true),
    file("SOUL.md", `# Soul\n\nOperate with user consent, clear boundaries, and explicit approvals for external side effects.\n`, true),
    file("USER.md", "# User\n\nDurable user preferences and profile facts belong here after review.\n", true),
    file("IDENTITY.md", `# Identity\n\nAgent: ${agentName}\nWorkspace: ${workspaceRoot}\n`, true),
    file("TOOLS.md", `# Tools\n\n${toolLines}\n${plannedSection}${desktopRefusal !== undefined ? `\n## Desktop Control\n\n${desktopRefusal}. The computer_* tools stay listed; each call is refused until Desktop Control can run here.\n` : ""}`, true),
    file("HEARTBEAT.md", "# Heartbeat\n\nTrack scheduled automations, gateway health, and stale approvals here.\n", true),
    file("BOOT.md", "# Boot\n\nLoad AGENTS.md, USER.md, MEMORY.md, SKILLPACKS.md, INTEGRATIONS.md, skills, and active connector state before work.\n", true),
    file("BOOTSTRAP.md", "# Bootstrap\n\nInitial workspace bootstrap manifest for local-first operation.\n", true),
    file(
      "MEMORY.md",
      "# Memory\n\nReviewed durable memories are summarized here. Raw session logs stay out of this file.\n\nUse memory snapshots, context versions, typed links, and review notes before promoting cross-agent shared memory.\n",
      true
    ),
    file(
      "SKILLPACKS.md",
      "# Skillpacks\n\nCapability packs imported from external or local folders must declare tools, permissions, memory seeds, evals, compatibility, pinned source version, provenance, rollback, and review status before activation.\n\nThis file is a human-readable workspace manifest. The activation transaction, source pin, doctor/eval evidence, and rollback ref belong in `.omega/skillpacks/` so user notes cannot be confused with installed state.\n",
      true
    ),
    file(
      "INTEGRATIONS.md",
      "# Integrations\n\nAccount, channel, and event-bus connectors must declare owner, auth mode, data classes, polling or webhook cadence, approval policy, and memory write policy.\n\nConnectors listed here are declarations, not grants. Account connection, auto-fetch, outbound messages, remote writes, and memory writes require scoped approval records under `.omega/integrations/`.\n",
      true
    ),
    file("memory/.gitkeep", "", false),
    file("skills/README.md", "# Skills\n\nPlace reviewed procedural skills here as portable skill folders. Imported capability packs must pass doctor, eval, permission diff, and rollback checks.\n", false),
    file("canvas/README.md", "# Canvas\n\nWorking artifacts, drafts, and generated media live here.\n", false)
  ];
}

function statusNote(connectorDefinition: OmegaConnectorDefinition): string {
  if (connectorDefinition.status === "planned") return " (planned: no package in this release exports anything behind it)";
  if (connectorDefinition.status === "partial") {
    const planned = connectorDefinition.plannedTools ?? [];
    return planned.length > 0 ? ` (partial: ${planned.join(", ")} ${planned.length === 1 ? "is" : "are"} planned)` : " (partial)";
  }
  return "";
}

function file(path: string, content: string, required: boolean): OmegaWorkspaceBootstrapFile {
  return {
    path,
    kind: path.endsWith(".md") ? "markdown" : "placeholder",
    content,
    required
  };
}

function connectorToMetadata(connectorDefinition: OmegaConnectorDefinition): JsonObject {
  return cleanObject({
    id: connectorDefinition.id,
    name: connectorDefinition.name,
    kind: connectorDefinition.kind,
    category: connectorDefinition.category,
    summary: connectorDefinition.summary,
    sources: [...connectorDefinition.sources],
    auth: [...connectorDefinition.auth],
    risk: connectorDefinition.risk,
    status: connectorDefinition.status,
    modalities: connectorDefinition.modalities === undefined ? undefined : [...connectorDefinition.modalities],
    tools: connectorDefinition.tools === undefined ? undefined : [...connectorDefinition.tools],
    plannedTools: connectorDefinition.plannedTools === undefined ? undefined : [...connectorDefinition.plannedTools],
    skills: connectorDefinition.skills === undefined ? undefined : [...connectorDefinition.skills],
    requiredEnv: connectorDefinition.requiredEnv === undefined ? undefined : [...connectorDefinition.requiredEnv],
    tags: connectorDefinition.tags === undefined ? undefined : [...connectorDefinition.tags],
    mcpAllowlistId: connectorDefinition.mcpAllowlistId
  });
}

function agentSpecToJson(agent: AgentSpec): JsonObject {
  return JSON.parse(JSON.stringify(agent)) as JsonObject;
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function uniqueModalities(values: readonly Modality[]): Modality[] {
  return uniqueStrings(values) as Modality[];
}

function sanitizeId(value: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized.length > 0 ? sanitized : "agent";
}

/** Desktop Control's status from the sandbox host answer's Docker probe where it has one, else this host's Docker. */
function desktopControlStatus(host: SandboxNetworkNoneHostReport | undefined): DesktopControlHostReport {
  return host?.docker !== undefined ? desktopControlHostFromDocker(host.docker) : describeDesktopControlHost();
}

function desktopControlToMetadata(report: DesktopControlHostReport): JsonObject {
  return report.available
    ? { available: true, dockerServerVersion: report.dockerServerVersion, summary: report.summary }
    : { available: false, reason: report.reason, summary: report.summary };
}

// Desktop Control's host status. At the end so that no line above it moves (the docs cite this file by line number).
import {
  createDesktopControlUnavailableTools,
  describeDesktopControlHost,
  desktopControlHostFromDocker,
  type DesktopControlHostReport
} from "./desktop-control-host.js";
