// The local web chat surface's parity attestation — one concern: state, for ONE served web runtime,
// the eleven facts the parity gate compares, and seal them against the canonical controller the
// server already owns.
//
// WHY: this assembly was one of the
// five that could not attest — `createWebChatServer` built an `OmegaApp` and nothing anywhere said
// what it composed. The C1 blocker never applied to it the way it applied to managed: `createOmega`
// has exposed a canonical controller since `framework.ts:849`, so the surface was UNMIGRATED rather
// than structurally incapable. What it could not do before was name the attestor: `assembleSurface`
// lives in `@omega/agent-harness` and takes a full `OmegaSurfaceBinding`, which exists to BUILD an
// agent — this surface already built one. With the contract in `@omega/core`
// (`core/src/surface-declaration.ts`) the surface supplies a DECLARATION and the controller it
// already owns — exactly the relationship managed now has through `createManagedSurfaceDeclaration`.
//
// EVERY VALUE BELOW IS READ, NEVER GUESSED: the sandbox restriction constants are the exact ones
// `webSandboxFactory` builds from, the organ posture is read off the wiring `buildLocalSurfaceOrgans`
// returned, the verifier identity names the same model-skeptic substitution the TUI declares (same
// construction seam, same profile posture), and `maxTurns` is read off the live runtime rather than
// restated. The attestation is sealed ONCE per server: the composition it describes (controller,
// providers, tools, memory, organs, approval handler) is fixed at construction, so a per-turn
// re-attestation would only re-derive the same record with a new execution id.
//
// WHAT THIS IS NOT: not a levelling device. The web surface's fail-closed non-interactive approval
// handler, its in-memory default store and its browser plane are stated, not harmonised.
//
// THE BROWSER FACTS ARE GENERATED: the declaration once said this surface mounts no
// `browser*` tool while a host with Playwright Chromium mounted fifteen. The browser origin policy and
// its divergence rationale are now built from the tools the runtime actually registered, so the record
// names every mounted tool that reaches the network and cannot drift from what the model is offered.

import {
  attestOmegaSurface,
  knownSurfaceFact,
  surfaceOrganPostureFromWiring,
  type AgentSpec,
  type AttestedOmegaSurface,
  type JsonValue,
  type MemoryStore,
  type ModelProvider,
  type OmegaApp,
  type OmegaSurfaceDeclaration,
  type SurfaceBrowserOriginPolicy,
  type SurfaceDeclaredDivergence,
  type SurfaceSandboxRestrictions,
  type SurfaceVerifierIdentity,
  type ToolDefinition
} from "@omega/core";
import { toolNameLooksBrowser } from "./chat/approval-gate.js";
import { CHAT_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID } from "./chat/omega-runtime.js";
import { toolReachesNetwork } from "./chat/unattended-trust-gate.js";

/** The surface identity this server attests under, in the TUI descriptor's vocabulary. */
export const WEB_SURFACE_DESCRIPTOR = Object.freeze({
  id: "local-web",
  presentationMode: "http-html/v1",
  transportMode: "local-http/v1"
} as const);

/**
 * The differences from the other attesting surfaces this one states are DECISIONS. Same rule as the
 * TUI's list: every axis stays compared, stays in every report, and still makes two numbers
 * non-interchangeable; declaring only records that somebody decided, so the unification gate can
 * fail on drift instead of on everything. The browser entry is generated ({@link webDeclaredDivergences}).
 */
const WEB_STATIC_DIVERGENCES: readonly SurfaceDeclaredDivergence[] = Object.freeze([
  {
    axis: "sandboxRestrictions",
    rationale:
      "the web runtime runs on the operator's own non-ephemeral machine, so — exactly like the " +
      "terminal chat — it denies rm/sudo/shutdown/reboot/mkfs/dd and the paths " +
      ".git/.env/.ssh/secrets/.omega; managed runs in a disposable workspace and denies nothing. " +
      "Harmonising in either direction arms rm on a laptop or lets a benchmark configure away a " +
      "product default."
  },
  {
    axis: "approvalMode",
    rationale:
      "the web chat decides approvals in code, fail-closed (web-command.ts webApproveTool): a " +
      "high-risk command is denied because no interactive prompt exists. The TUI exposes a " +
        "four-way operator axis because a terminal operator can answer, and managed suspends for " +
        "a durable review. Three different products, not drift."
  },
  {
    axis: "memoryMode",
    rationale:
      "the web chat's governed store defaults to in-memory (injectable for tests); the TUI carries " +
      "a durable FileMemoryStore across restarts and managed binds a tenant-owned task journal. A " +
      "benchmark arm must start from nothing or the measurement is contaminated by earlier tasks."
  },
  {
    axis: "verifier",
    rationale:
      "the web chat runs the same model-skeptic substitution the TUI declares whenever no " +
      "isolated Docker workspace exists to stage an executed-spec attempt in, and keeps the " +
      "profile's fail-closed block posture. A bench arm with real isolation runs the executed " +
      "verifier. Equalising them would either disarm the gate or refuse every turn."
  },
  {
    axis: "composition.model",
    rationale:
      "the web chat binds ONE resolved provider for the life of the server (Echo by default, a " +
      "connect-backend or gateway provider when configured); the TUI wraps a dynamic provider and " +
      "can rebind mid-turn. A run whose provider can change is a different measurement."
  },
  {
    axis: "composition.rsi",
    rationale:
      "the web chat mounts no RSI state in its run path, while the TUI carries live RSI state " +
      "including a promoted member agent spec. A surface that can self-modify mid-session is not " +
      "the surface a benchmark measures."
  }
]);

/**
 * Every mounted tool, by name, in three groups: the ones that drive a browser (`toolNameLooksBrowser`), the other ones
 * that reach the network by their declaration (`toolReachesNetwork`), and the rest, which declare no network.
 */
export function webMountedNetworkTools(mountedTools: readonly ToolDefinition[]): {
  readonly browser: readonly string[];
  readonly network: readonly string[];
  readonly local: readonly string[];
} {
  const names = (keep: (tool: ToolDefinition) => boolean): string[] => mountedTools.filter(keep).map((tool) => tool.name).sort();
  return {
    browser: names((tool) => toolNameLooksBrowser(tool.name)),
    network: names((tool) => !toolNameLooksBrowser(tool.name) && toolReachesNetwork(tool.annotations)),
    local: names((tool) => !toolNameLooksBrowser(tool.name) && !toolReachesNetwork(tool.annotations))
  };
}

/** The browser origin policy of the tools actually mounted: none mounted, or Playwright with no allowlist. */
export function webBrowserOriginPolicy(mountedTools: readonly ToolDefinition[]): SurfaceBrowserOriginPolicy {
  return webMountedNetworkTools(mountedTools).browser.length > 0 ? { kind: "unrestricted" } : { kind: "no-browser" };
}

/**
 * The divergences this server declares, with the browser entry generated from the tools it mounted. It names every
 * mounted tool, so a tool added to the toolkit (or a Playwright install that adds fifteen) appears in the record
 * without anyone editing it.
 */
export function webDeclaredDivergences(mountedTools: readonly ToolDefinition[]): readonly SurfaceDeclaredDivergence[] {
  const { browser, network, local } = webMountedNetworkTools(mountedTools);
  const list = (names: readonly string[]): string => (names.length > 0 ? names.join(", ") : "none");
  const plane = browser.length > 0
    ? `the web chat mounts ${browser.length} browser tools (${list(browser)}), which drive the operator's own ` +
      "Playwright Chromium with no origin allowlist"
    : "the web chat mounts no browser plane (no `browser*` tool is mounted)";
  return Object.freeze([
    ...WEB_STATIC_DIVERGENCES.slice(0, 2),
    {
      axis: "browserOriginPolicy",
      rationale:
        `${plane}; its other tools that reach the network by their declaration, with no origin allowlist: ${list(network)}; ` +
        `the tools that declare no network: ${list(local)}. In a directory running REDUCED every tool that reaches the ` +
        "network is refused before it runs. The TUI drives the operator's Playwright with no origin policy and managed's " +
        "authored default is a fail-closed empty allowlist. Three different products, not drift."
    },
    ...WEB_STATIC_DIVERGENCES.slice(2)
  ]);
}

export interface AttestWebChatSurfaceInput {
  /** The app the server just built. Its canonical controller is attested, never rebuilt. */
  readonly app: OmegaApp;
  /** The dispatch spec the server registered — with its tool inventory declared. */
  readonly agentSpec: AgentSpec;
  /** `${port}`-qualified id of this server instance; the composition is per-server, not per-turn. */
  readonly executionId: string;
  /** The resolved provider the server bound at construction. */
  readonly provider: ModelProvider;
  /** The governed memory store the server holds (default in-memory). */
  readonly memory: MemoryStore;
  /** The exact organ wiring `buildLocalSurfaceOrgans` returned for this server. */
  readonly organs: Readonly<Record<string, unknown>>;
  /** What `webSandboxFactory` refuses, stated from the same constants it builds from. */
  readonly sandboxRestrictions: SurfaceSandboxRestrictions;
  /** The workspace root the sandbox is confined to. Hashed into the sandbox identity, never echoed. */
  readonly workspaceRoot: string;
}

/**
 * Seal the web chat server's surface attestation against its own controller.
 *
 * Never throws by posture (`attestOmegaSurface` degrades): a bookkeeping failure must not decide
 * whether the chat server starts. A composition that cannot be sealed reports the five
 * controller-derived facts `unknown` with the sealing failure as their stated reason — the surface
 * still cannot claim a fact it did not establish.
 */
export function attestWebChatSurface(input: AttestWebChatSurfaceInput): AttestedOmegaSurface {
  // The tools the model is offered: the declared inventory, each as the runtime registered it.
  const mountedTools = (input.agentSpec.tools ?? [])
    .map((name) => input.app.runtime.tools.get(name))
    .filter((tool): tool is ToolDefinition => tool !== undefined);
  const declaration: OmegaSurfaceDeclaration = {
    surfaceId: WEB_SURFACE_DESCRIPTOR.id,
    // Read off the tools the runtime registered (`toolNameLooksBrowser` is the convention): `no-browser`
    // when none is mounted, as the TUI reports when its plane is absent; `unrestricted` when Playwright
    // tools are, since this surface passes them no origin allowlist.
    browserOriginPolicy: knownSurfaceFact(webBrowserOriginPolicy(mountedTools)),
    sandboxRestrictions: knownSurfaceFact(input.sandboxRestrictions),
    organPosture: knownSurfaceFact(
      surfaceOrganPostureFromWiring({
        organs: input.organs,
        decidedBy:
          "buildLocalSurfaceOrgans (cli/src/web-command.ts): the one seam both local surfaces " +
          "build from, so the web chat runs the same flagship stack as the terminal chat"
      }).posture
    ),
    // The SAME substitution the TUI declares whenever no isolated verifier sandbox exists:
    // `buildLocalSurfaceOrgans` wires `createChatModelSkepticVerifier` verbatim, so the identity
    // names that construction seam and keeps the alpha profile's fail-closed `block` posture.
    verifier: knownSurfaceFact<SurfaceVerifierIdentity>({
      mode: "model-skeptic",
      isolationUnavailable: "block",
      implementationId: CHAT_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID
    }),
    maxTurns: knownSurfaceFact(input.app.runtime.maxTurns),
    // No delegate_to_society tool is mounted, and this surface has no out-of-controller
    // orchestration: the unified-mind capability plane is a read-only API recall, never a runtime
    // the chat loop dispatches to. `off` is therefore a statement of fact, not a default.
    societyMode: knownSurfaceFact("off" as const),
    declaredDivergences: webDeclaredDivergences(mountedTools)
  };

  return attestOmegaSurface({
    declaration,
    composition: {
      controller: input.app.controller,
      agent: input.agentSpec,
      mountedToolNames: input.agentSpec.tools ?? [],
      executionId: input.executionId,
      surface: {
        surfaceName: WEB_SURFACE_DESCRIPTOR.id,
        presentationMode: WEB_SURFACE_DESCRIPTOR.presentationMode,
        transportMode: WEB_SURFACE_DESCRIPTOR.transportMode
      },
      modelRoute: {
        providerId: input.provider.id,
        supports: [...input.provider.supports].sort(),
        honorsMaxOutputTokens: input.provider.honorsMaxOutputTokens === true,
        billing: input.provider.billing ?? "unspecified"
      } as JsonValue,
      memoryContext: {
        mode: input.memory.constructor.name,
        durability: "none",
        recall: "runtime-policy"
      } as JsonValue,
      societyDeclaration: {
        mechanism: "none",
        capabilityPlane: "read-only-api-recall"
      } as JsonValue,
      sandboxIdentity: {
        kind: "local",
        workspaceRoot: input.workspaceRoot
      } as JsonValue,
      rsi: {
        enabled: false,
        state: { mode: "not-mounted-on-local-web" }
      }
    }
  });
}
