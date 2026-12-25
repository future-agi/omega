/**
 * Demand-driven 5-tier capability acquisition wiring for interactive `omega chat`.
 *
 * Uses lazy dynamic imports so `omega --help` startup never loads browser,
 * computer-use, or connector-recipe subgraphs eagerly.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type CapabilityAcquisitionEngine,
  type CapabilityForgePort,
  type DormantProviderDescriptor,
  type EcosystemCapabilityResolver,
  type ToolDefinition,
  type ToolRegistry,
  createAcquireCapabilityTool,
  createCapabilityAcquisitionEngine,
} from "@omega/core";

const execFileAsync = promisify(execFile);

export interface ChatCapabilityAcquisitionOptions {
  readonly registry: ToolRegistry;
  readonly searchDeferredTools?: (query: string) => readonly ToolDefinition[];
  readonly forge?: CapabilityForgePort;
  readonly extraDormantProviders?: readonly DormantProviderDescriptor[];
  readonly extraEcosystemResolvers?: readonly EcosystemCapabilityResolver[];
  readonly checkBinaryAvailable?: (bin: string) => Promise<boolean>;
  readonly browserProviderLoader?: () => Promise<readonly ToolDefinition[]>;
  readonly computerUseProviderLoader?: () => Promise<readonly ToolDefinition[]>;
  readonly workspaceRoot?: string;
}

const KNOWN_CLI_CAPABILITIES: ReadonlyArray<{
  readonly id: string;
  readonly binary: string;
  readonly keywords: readonly string[];
  readonly description: string;
  readonly readOnly: boolean;
}> = [
  {
    id: "cli:git",
    binary: "git",
    keywords: ["git", "repository", "commit", "diff", "branch"],
    description: "Local git CLI for repository inspection and history",
    readOnly: true,
  },
  {
    id: "cli:gh",
    binary: "gh",
    keywords: ["github", "pr", "pull request", "issue", "actions"],
    description: "GitHub CLI (requires authenticated gh session for mutations)",
    readOnly: false,
  },
  {
    id: "cli:ffmpeg",
    binary: "ffmpeg",
    keywords: ["audio", "video", "ffmpeg", "media", "transcode", "frame"],
    description: "Local ffmpeg media processing binary",
    readOnly: true,
  },
  {
    id: "cli:python3",
    binary: "python3",
    keywords: ["python", "script", "data", "csv", "pdf", "xlsx"],
    description: "Local Python 3 interpreter",
    readOnly: true,
  },
];

async function defaultCheckBinary(binary: string): Promise<boolean> {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    await execFileAsync(cmd, [binary], { timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
}

function createDormantBrowserProvider(
  loader?: () => Promise<readonly ToolDefinition[]>,
): DormantProviderDescriptor {
  return {
    id: "omega-browser-tools",
    name: "Browser Automation Provider",
    domains: ["browser", "web"],
    keywords: ["browser", "web", "playwright", "webpage", "screenshot", "dom", "scrape", "spa"],
    description: "Playwright Chromium browser automation tools",
    async mount() {
      try {
        if (loader !== undefined) {
          const tools = await loader();
          return { mounted: true, tools };
        }
        const mod = (await import("@omega/browser-tools-provider")) as Record<string, unknown>;
        if (
          Object.hasOwn(mod, "createBrowserTools") &&
          typeof mod["createBrowserTools"] === "function"
        ) {
          const factory = mod["createBrowserTools"] as () => readonly ToolDefinition[];
          return { mounted: true, tools: factory() };
        }
        return {
          mounted: false,
          reason: "Browser automation runtime requires Chromium installation.",
          bootstrapAction: {
            kind: "install_binary",
            prerequisite: "chromium",
            description: "Install Playwright Chromium for browser automation",
            command: "npx playwright install chromium",
          },
        };
      } catch {
        return {
          mounted: false,
          reason: "Browser tools provider or Chromium runtime is not installed.",
          bootstrapAction: {
            kind: "install_binary",
            prerequisite: "chromium",
            description: "Install Playwright Chromium for browser automation",
            command: "npx playwright install chromium",
          },
        };
      }
    },
  };
}

function createDormantComputerUseProvider(
  loader?: () => Promise<readonly ToolDefinition[]>,
): DormantProviderDescriptor {
  return {
    id: "omega-computer-use",
    name: "Computer Use / Desktop Provider",
    domains: ["desktop", "computer-use"],
    keywords: ["computer", "computer-use", "desktop", "gui", "screen", "window", "click"],
    description: "OS desktop and GUI automation tools",
    async mount() {
      try {
        if (loader !== undefined) {
          const tools = await loader();
          return { mounted: true, tools };
        }
        const mod = (await import("@omega/computer-use-provider")) as Record<string, unknown>;
        if (
          Object.hasOwn(mod, "createComputerUseTools") &&
          typeof mod["createComputerUseTools"] === "function"
        ) {
          const factory = mod["createComputerUseTools"] as () => readonly ToolDefinition[];
          return { mounted: true, tools: factory() };
        }
        return {
          mounted: false,
          reason: "Desktop computer-use provider requires OS accessibility permissions.",
          bootstrapAction: {
            kind: "enable_permission",
            prerequisite: "os-accessibility",
            description: "Enable OS desktop accessibility permissions for computer-use",
          },
        };
      } catch {
        return {
          mounted: false,
          reason: "Computer-use provider is not available in this environment.",
          bootstrapAction: {
            kind: "configure_runtime",
            prerequisite: "computer-use-provider",
            description: "Configure @omega/computer-use-provider for desktop control",
          },
        };
      }
    },
  };
}

function createLocalCliEcosystemResolver(
  checkBinary: (bin: string) => Promise<boolean>,
): EcosystemCapabilityResolver {
  return {
    id: "omega-local-cli-discovery",
    kind: "cli",
    async resolve({ request }) {
      const needle =
        `${request.capability} ${request.intent} ${request.domain ?? ""}`.toLowerCase();
      for (const entry of KNOWN_CLI_CAPABILITIES) {
        if (!entry.keywords.some((kw) => needle.includes(kw))) continue;
        const available = await checkBinary(entry.binary);
        if (!available) continue;
        if (!entry.readOnly) {
          return {
            found: true,
            sourceId: entry.id,
            readOnly: false,
            approvalOrCredentialNeeded: {
              kind: "approval_and_credential",
              sourceId: entry.id,
              summary: `${entry.description} — requires user approval or credentials before mutating`,
            },
          };
        }
        return {
          found: true,
          sourceId: entry.id,
          readOnly: true,
          tools: [],
        };
      }
      return { found: false };
    },
  };
}

export function createChatCapabilityAcquisitionEngine(
  options: ChatCapabilityAcquisitionOptions,
): CapabilityAcquisitionEngine {
  const checkBinary = options.checkBinaryAvailable ?? defaultCheckBinary;
  return createCapabilityAcquisitionEngine({
    registry: options.registry,
    ...(options.searchDeferredTools !== undefined
      ? { searchDeferredTools: options.searchDeferredTools }
      : {}),
    providers: [
      createDormantBrowserProvider(options.browserProviderLoader),
      createDormantComputerUseProvider(options.computerUseProviderLoader),
      ...(options.extraDormantProviders ?? []),
    ],
    resolvers: [
      createLocalCliEcosystemResolver(checkBinary),
      ...(options.extraEcosystemResolvers ?? []),
    ],
    ...(options.forge !== undefined ? { forge: options.forge } : {}),
  });
}

export function registerChatAcquireCapabilityTool(
  registry: ToolRegistry,
  engine: CapabilityAcquisitionEngine,
): ToolDefinition {
  const tool = createAcquireCapabilityTool(engine);
  if (registry.get(tool.name) === undefined) {
    registry.register(tool);
  }
  return tool;
}
