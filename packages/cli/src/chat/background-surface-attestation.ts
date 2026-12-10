// The chat background lane's surface parity attestation — one concern: state, for ONE isolated
// worktree lane, the eleven facts the parity gate compares, and seal them against the canonical
// controller the lane just built.
//
// WHY: the worktree background
// lane was one of the five assemblies that could not attest — `createBackgroundApp` called
// `createOmega` and nothing said what it composed. It was UNMIGRATED rather than structurally
// incapable: `createOmega` exposes the canonical controller (`framework.ts:849`) and the lane's
// sub-agent declares its tool inventory by construction (`buildChatSubAgent` sets `spec.tools` from
// the same definitions it registers), so the sealer's `mountedToolNames === agent.tools` invariant
// holds without touching the run path. With the attestor in `@omega/core`
// (`core/src/surface-declaration.ts`) the lane supplies a DECLARATION and the controller it owns —
// the same relationship managed has through `createManagedSurfaceDeclaration`.
//
// SCOPE: this covers the ISOLATED-WORKTREE assembly — the `createOmega` at `background-runtime.ts`
// that PARITY-TODAY names. An artifact-only lane reuses the chat's own app (`input.app`), whose
// controller the TUI already attests every turn; that lane adds no new assembly to measure.
//
// WHAT THIS IS NOT: not a levelling device. The lane's lean organ wiring (a rot detector and
// nothing else), its missing verifier, and its 8-turn default cap are stated as facts, not
// harmonised toward the TUI it was spawned from. The cap is deliberately left UNDECLARED in
// `declaredDivergences` — nobody chose it for the lane, so it keeps reporting as drift.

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
  type SurfaceDeclaredDivergence,
  type SurfaceVerifierIdentity,
  type ToolDefinition
} from "@omega/core";
import { toolNameLooksBrowser } from "./approval-gate.js";
import { surfaceBrowserOriginPolicy, type ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import {
  CHAT_DENIED_COMMANDS,
  CHAT_FORBIDDEN_PATHS,
  resolveChatShellConfinement
} from "./sandbox-policy.js";

/** The surface identity one background lane attests under. */
export const BACKGROUND_LANE_SURFACE_DESCRIPTOR = Object.freeze({
  id: "local-background",
  presentationMode: "ink-tui-background/v1",
  transportMode: "local-controller/v1"
} as const);

/**
 * A lane wires no adversarial verifier of any kind — only a context-rot detector. Naming that by
 * id (rather than a bare `not-applicable`) keeps it distinct from surfaces whose verifier was
 * disarmed by a posture decision.
 */
export const BACKGROUND_LANE_NO_VERIFIER_IMPLEMENTATION_ID =
  "omega-chat-background-no-adversarial-verifier/v1" as const;

/**
 * The differences from the other attesting surfaces a lane states are DECISIONS. `maxTurns` is
 * deliberately absent: the lane runs the runtime's default 8-turn cap that nobody chose for it,
 * which is drift worth seeing, not a decision to record.
 */
export const BACKGROUND_LANE_DECLARED_DIVERGENCES: readonly SurfaceDeclaredDivergence[] =
  Object.freeze([
    {
      axis: "sandboxRestrictions",
      rationale:
        "the lane runs on the operator's own non-ephemeral machine inside an isolated git " +
        "worktree, under the same chatSandboxPolicy as the TUI: it denies rm/sudo/shutdown/" +
        "reboot/mkfs/dd and the paths .git/.env/.ssh/secrets/.omega. Managed runs in a disposable " +
        "workspace and denies nothing."
    },
    {
      axis: "verifier",
      rationale:
        "the lane wires no adversarial verifier: a refutation re-drives the turn and can end it " +
        "with AdversarialVerificationExhaustedError, and a background lane has no operator " +
        "watching the failure. The TUI's model-skeptic substitution exists because a human is " +
        "present; here the honest state is none."
    },
    {
      axis: "browserOriginPolicy",
      rationale:
        "a lane mounts the operator-machine browser (when its sub-agent's scope includes it) " +
        "with no origin policy, like the TUI; managed's authored default is a fail-closed empty " +
        "allowlist that must not be reachable from an unattended lane."
    },
    {
      axis: "memoryMode",
      rationale:
        "the lane shares the chat's durable, provenance-stamped memory store so a follow-up lane " +
        "recalls what the session learned; a benchmark arm must start from nothing or the " +
        "measurement is contaminated by earlier tasks."
    },
    {
      axis: "composition.controller",
      rationale:
        "the lane deliberately runs lean — a context-rot detector and no other organ, no " +
        "verifier, the default turn cap — while the TUI's controller carries the flagship " +
        "eight-slot stack. An unattended lane is a different product, not a misconfigured TUI."
    },
    {
      axis: "composition.model",
      rationale:
        "the lane binds the chat's provider directly; the TUI wraps its own in " +
        "createChatWorkflowRuntimeProvider so it can rebind the vendor mid-turn. The lane has no " +
        "mid-turn operator, so the wrapper would buy nothing."
    },
    {
      axis: "composition.rsi",
      rationale:
        "the lane mounts no RSI state, while the TUI carries live RSI state including a promoted " +
        "member agent spec. A surface that can self-modify mid-session is not what an unattended " +
        "lane should be."
    }
  ]);

export interface AttestBackgroundLaneSurfaceInput {
  /** The app the lane just built. Its canonical controller is attested, never rebuilt. */
  readonly app: OmegaApp;
  /** The sub-agent spec the lane dispatches — `buildChatSubAgent` output, tools declared. */
  readonly agentSpec: AgentSpec;
  /** The lane's durable task id — the dispatch this attestation describes. */
  readonly executionId: string;
  /** The provider the lane bound (the chat's own, shared). */
  readonly provider: ModelProvider;
  /** The chat's memory store the lane shares. */
  readonly memory: MemoryStore;
  /** The exact tool definitions registered for this lane, read for the browser-plane test. */
  readonly mountedTools: readonly ToolDefinition[];
  /** The exact organ wiring `createBackgroundApp` built ({rotDetector} today, possibly preAction). */
  readonly organs: Readonly<Record<string, unknown>>;
  /** The worktree root the lane's sandbox is confined to. Hashed, never echoed. */
  readonly sandboxRoot: string;
  /** The origin policy the session's browser tools were built with. Required: an omission is a type error, never `unrestricted`. */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
}

/**
 * Seal one worktree lane's surface attestation against its own controller.
 *
 * Never throws by posture (`attestOmegaSurface` degrades): a bookkeeping failure must not decide
 * whether the lane runs. The run-path values — the sandbox restriction constants, the organ
 * wiring, the mounted inventory — are the same objects the runtime holds, so the record cannot
 * drift from what executes.
 */
export function attestBackgroundLaneSurface(
  input: AttestBackgroundLaneSurfaceInput
): AttestedOmegaSurface {
  const browserMounted = input.mountedTools.some((tool) => toolNameLooksBrowser(tool.name));
  const declaration: OmegaSurfaceDeclaration = {
    surfaceId: BACKGROUND_LANE_SURFACE_DESCRIPTOR.id,
    // Same convention as the TUI: a mounted `browser*` tool means the operator's own browser, under the
    // origin policy the session's config gives its tools; anything else means the question does not arise.
    browserOriginPolicy: knownSurfaceFact(
      browserMounted
        ? surfaceBrowserOriginPolicy(input.browserOriginPolicy)
        : ({ kind: "no-browser" as const })
    ),
    // The lane's sandbox is `new LocalSandbox(chatSandboxPolicy(sandboxRoot))` verbatim
    // (`background-runtime.ts:1239,1280`), so the restrictions are read from the same constants and
    // the same env the policy itself reads.
    sandboxRestrictions: knownSurfaceFact({
      commandDenylist: CHAT_DENIED_COMMANDS,
      forbiddenPaths: CHAT_FORBIDDEN_PATHS,
      inheritEnv: false,
      confineShell: resolveChatShellConfinement()
    }),
    organPosture: knownSurfaceFact(
      surfaceOrganPostureFromWiring({
        organs: input.organs,
        decidedBy:
          "createBackgroundApp (cli/src/chat/background-runtime.ts): the lane wires a context-rot " +
          "detector and nothing else"
      }).posture
    ),
    verifier: knownSurfaceFact<SurfaceVerifierIdentity>({
      mode: "none",
      isolationUnavailable: "not-applicable",
      implementationId: BACKGROUND_LANE_NO_VERIFIER_IMPLEMENTATION_ID
    }),
    maxTurns: knownSurfaceFact(input.app.runtime.maxTurns),
    // A lane reaches no society: its sub-agent inventory is a narrowed read of the chat toolkit
    // (no delegate_to_society), and society routing lives in the chat controller it was spawned
    // from, which self-attests separately. `off` is a statement of fact.
    societyMode: knownSurfaceFact("off" as const),
    declaredDivergences: BACKGROUND_LANE_DECLARED_DIVERGENCES
  };

  return attestOmegaSurface({
    declaration,
    composition: {
      controller: input.app.controller,
      agent: input.agentSpec,
      mountedToolNames: input.agentSpec.tools ?? [],
      executionId: input.executionId,
      surface: {
        surfaceName: BACKGROUND_LANE_SURFACE_DESCRIPTOR.id,
        presentationMode: BACKGROUND_LANE_SURFACE_DESCRIPTOR.presentationMode,
        transportMode: BACKGROUND_LANE_SURFACE_DESCRIPTOR.transportMode
      },
      modelRoute: { providerId: input.provider.id } as JsonValue,
      memoryContext: {
        mode: input.memory.constructor.name,
        durability: "none",
        sharedWith: "chat-session"
      } as JsonValue,
      societyDeclaration: { mechanism: "none" } as JsonValue,
      sandboxIdentity: {
        kind: "local",
        isolation: "git-worktree",
        sandboxRoot: input.sandboxRoot
      } as JsonValue,
      rsi: {
        enabled: false,
        state: { mode: "not-mounted-on-background-lane" }
      }
    }
  });
}
