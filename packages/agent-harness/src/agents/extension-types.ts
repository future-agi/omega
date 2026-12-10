/**
 * Phase 3 option and event types: declared subagents, local skills, MCP servers and a sandboxed shell.
 * Every one is opt-in and configured by the host; none is enabled by a model, a skill or a server.
 */

import type { Message } from "@omega/core";

/** Host-owned namespace: neither a child invocation id nor a model-supplied history key. */
export interface OmegaAgentSpecialistHistoryKey {
  readonly parentSessionId: string;
  readonly specialist: string;
}
/** Conversation storage only, not crash checkpoints, shared memory or approval state. */
export interface OmegaAgentSpecialistHistory {
  /** Return only this key's transcript, or undefined for a fresh specialist. */
  load(key: OmegaAgentSpecialistHistoryKey, signal: AbortSignal): Promise<readonly Message[] | undefined>;
  /** Replace this key's transcript. Honor cancellation before publishing; rejection fails the delegation. */
  save(key: OmegaAgentSpecialistHistoryKey, messages: readonly Message[], signal: AbortSignal): Promise<void>;
  /** Most recent whole user-started exchanges retained. Default 8, range 1..64. */
  readonly maxExchanges?: number;
  /** Serialized transcript UTF-8 bytes. Default 64000, range 1024..2000000. Oversized exchanges are dropped whole. */
  readonly maxBytes?: number;
}

/** One declared specialist. It runs through core's registered-agent path in a context of its own. */
export interface OmegaAgentSubagent {
  /** Agent id the parent names when delegating: 1-48 of a-z, 0-9, '_' or '-', starting with a letter. */
  readonly name: string;
  /** What the specialist is for; shown to the parent model in the delegate tool's schema. */
  readonly description: string;
  /** The specialist's own instructions. It never sees the parent's history or todos. */
  readonly instructions: string;
  /**
   * Tool names, each one the parent itself has (never todo, memory or expand). A child can never gain a
   * tool the parent lacks. Default: file_list, file_read and workspace_search. `omega_delegate` is allowed
   * only when `maxDepth` is at least 2.
   */
  readonly tools?: readonly string[];
  /** Loaded skills this specialist uses. Default: none. */
  readonly skills?: readonly string[];
  /** Tool-bearing turns of one delegation. Default: the lower of the parent's maxTurns and 8. */
  readonly maxTurns?: number;
  /** Opt-in private conversation per (parent session, specialist). Requires history, maxConcurrent: 1 and maxDepth: 1. */
  readonly persistence?: "session";
}
export interface OmegaAgentDelegationOptions {
  /** The declared specialists, each with a unique name. */
  readonly subagents: readonly OmegaAgentSubagent[];
  /** Delegation nesting: 1 (the default) lets only the parent delegate; at most 3. */
  readonly maxDepth?: number;
  /** Specialists running at once at each delegation depth. Default 2, at most 8. */
  readonly maxConcurrent?: number;
  /** Delegations per run, at every depth. Default 8, at most 64. */
  readonly maxDelegations?: number;
  /**
   * The most characters of a specialist's answer the parent gets back. Default 8000, at most 200000. A longer
   * answer is cut there, and the delegate result says so with `truncatedForParent: true` and the full `outputChars`.
   */
  readonly maxResultChars?: number;
  /** Host-provided child history; used only by specialists declaring persistence: "session". No built-in storage. */
  readonly history?: OmegaAgentSpecialistHistory;
}

/**
 * Local skills: `<directory>/<skill>/SKILL.md` with a `name` and `description` front matter. Directories are
 * searched in the order given and the FIRST skill of a name wins; a later one of the same name is reported
 * as shadowed. A skill only adds instructions: front-matter keys such as `allowed-tools` are ignored and
 * reported, and loading or using a skill never adds a tool, an approval or any other permission.
 */
export interface OmegaAgentSkillsOptions {
  /** Absolute existing directories chosen by the host, highest precedence first. */
  readonly directories: readonly string[];
  /** Pinned main-agent skills. Default: every loaded skill except explicitly optional names. */
  readonly use?: readonly string[];
  /** Host-declared optional skills: advertise metadata, load guidance on demand; cannot overlap use. */
  readonly optional?: readonly string[];
}

/** One local MCP server, started for each run and stopped when the run settles. */
export interface OmegaAgentMcpServer {
  /** 1-24 of a-z or 0-9, starting with a letter. Its tools are named `mcp_<name>_<tool>`. */
  readonly name: string;
  /** Absolute path of the executable that starts the server. */
  readonly command: string;
  /** Arguments passed to `command`. Default: none. */
  readonly args?: readonly string[];
  /** Explicit grants only; core gives the process a minimal environment and never the host's secrets. */
  readonly env?: Readonly<Record<string, string>>;
  /** Absolute working directory. Default: the workspace. */
  readonly cwd?: string;
  /**
   * Server tool names the HOST declares read-only; they run without approval. Every other tool needs a
   * per-call approval. The server's own `readOnlyHint` annotations are never trusted.
   */
  readonly readOnlyTools?: readonly string[];
  /** Per request. Default 30000 ms. */
  readonly requestTimeoutMs?: number;
  /**
   * Load this server's tools on demand through the provider's own tool search: `true` for every tool, or a list of the
   * server's own tool names. Anthropic Messages acts on it by default on supported models (`toolSearch: false` turns it
   * off); the OpenAI Responses provider only with `toolSearch`. `[]` defers nothing; names the server does not offer are
   * ignored. Default: none.
   */
  readonly deferLoading?: boolean | readonly string[];
}
export interface OmegaAgentMcpOptions {
  /** The local stdio servers, each with a unique name. */
  readonly servers: readonly OmegaAgentMcpServer[];
}

/** What a sandbox backend runs: a staged snapshot, read-only, plus one writable output directory. */
export interface OmegaAgentSandboxRunRequest {
  /** Host directory holding the staged workspace snapshot; the command sees it read-only at `/workspace`. */
  readonly stagedRoot: string;
  /** Host directory the command may write; it appears at `/workspace/<outputDir>`. */
  readonly outputHostDir: string;
  /** Workspace-relative output directory, such as `out`. */
  readonly outputDir: string;
  /** Contents the backend must find at `/workspace/.omega-stage` before it runs the command. */
  readonly stageNonce: string;
  readonly command: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal: AbortSignal;
}
export interface OmegaAgentSandboxRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly truncated: boolean;
}
/** An isolation backend. There is no host fallback: a backend that cannot isolate refuses to run. */
export interface OmegaAgentSandboxBackend {
  readonly kind: string;
  /** True only when the command can reach no network. Omega Agents refuses a backend that is not. */
  readonly networkDisabled: true;
  readonly description: string;
  run(request: OmegaAgentSandboxRunRequest): Promise<OmegaAgentSandboxRunResult>;
}
export interface OmegaAgentSandboxOptions {
  /** The isolation backend: `dockerSandboxBackend`, or `hostedSandboxBackend` over an E2B or Daytona backend. */
  readonly backend: OmegaAgentSandboxBackend;
  /** Workspace-relative directory the command may write, such as `out`; never hidden or protected. */
  readonly outputDir: string;
  /** One command's limit. Default 60000 ms, at most 600000 and never above maxDurationMs. */
  readonly timeoutMs?: number;
  /** Per stream. Default 64000 bytes. */
  readonly maxOutputBytes?: number;
}

/** One delegation's outcome, in the order delegations started. */
export interface OmegaAgentDelegationRecord {
  readonly agent: string;
  readonly callId: string;
  readonly depth: number;
  readonly status: "completed" | "failed" | "canceled" | "budget_exhausted";
  /** The child's final answer, truncated to 8000 characters. */
  readonly output: string;
  readonly toolsUsed: readonly string[];
  readonly error?: string;
}

/**
 * The browser (`browser_*` tools over `@omega/browser-tools-provider`), on by default. Each run gets its own headless
 * Chromium, launched on the run's first browser call and closed when the run settles; every call needs its own approval.
 * Without an installed Chromium the tools are still listed and each call returns an instruction to install one.
 */
export interface OmegaAgentBrowserOptions {
  /** Exact credential-free http(s) origins the browser may reach (redirects, popups and subresources included). Absent: the default reach, which refuses every request, of any type (page, frame, image, stylesheet, fetch, redirect hop, WebSocket), to a host that is not public http(s) (loopback, private, link-local, CGNAT, metadata, single-label, `.local`, `.internal` and the IPv6 private ranges), so private content does not load at all; `about:`, `data:` and `blob:` carry only what the page wrote. It judges the URL text: a public name that resolves to a private address and a request made by a service worker are not seen, and a page that lands on a private host after the check is dropped by the live page read; list origins to limit every request by origin. Absent, iframe text is left out of page snapshots, a screenshot is withheld (the result says why) when any frame of the page is not public http(s), and an `href` is judged as the host it names in any spelling (a relative one against the live page). */
  readonly allowedOrigins?: readonly string[];
  /** Origins the browser may not reach: exact credential-free http(s) origins and `*.host` patterns for every subdomain of a host. Every request to one (page, frame, image, fetch, redirect hop, popup, download, WebSocket) is refused, and a denied origin is refused even when `allowedOrigins` lists it. Works with or without `allowedOrigins`; the default private-host rules stay on. */
  readonly deniedOrigins?: readonly string[];
  /** `true` refuses every request whose host is an IP literal (IPv4 or IPv6, in any spelling), even one `allowedOrigins` lists. Named hosts are not affected. Default `false`. */
  readonly blockIpLiterals?: boolean;
  /** Default `true`. `false` shows the browser window on the machine running the agent. */
  readonly headless?: boolean;
}
