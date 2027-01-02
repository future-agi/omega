/**
 * The person's hands on the swarms that work now: to write to one agent, to stop only that one, to hold a swarm,
 * and to route per-worker / per-role model & reasoning effort overrides (`/swarm model`, `/swarm effort`).
 * Each swarm has controls of its own, and a task id says to which one an agent belongs. Core gives the controls
 * no right: they stop, hold and pass on words of the person, and nothing else.
 */
import {
  createSocietyTreeControl,
  type JsonObject,
  type SocietyAddMembersOptions,
  type SocietyAddMembersResult,
  type SocietyTreeControl,
} from "@omega/core";
import {
  normalizeSwarmEffort,
  parseSwarmRouteCommand,
  resolveSwarmMemberRoute,
  SWARM_MAX_EFFORT_WARNING,
  SWARM_ROUTE_COMMAND_HELP,
  type ResolvedSwarmMemberRoute,
  type SwarmEffortLevel,
  type SwarmMemberRouteOverride,
  type SwarmProviderCandidate,
  type SwarmRouteCommand,
  type SwarmRouteWarning,
} from "@omega/core/society-coordination";
import { wordToCopy } from "../copy-line.js";
import type { TuiSocietyControl } from "./tui/society-control.js";

export { parseSwarmRouteCommand, SWARM_ROUTE_COMMAND_HELP, type SwarmRouteCommand };

const FROM_THE_BOARD = "from Society Watch";

/** More agents for a swarm that works: parts in the short form of the call, with `files` for one that writes. */
export type JoinSwarm = (
  parts: readonly JsonObject[],
  options?: SocietyAddMembersOptions,
) => Promise<SocietyAddMembersResult>;

/** Outcome of mutating a worker or role model/effort override via `SwarmControls`. */
export type SwarmRouteUpdateResult =
  | {
      readonly ok: true;
      readonly target: string;
      readonly model?: string;
      readonly effort?: SwarmEffortLevel;
      readonly warning?: SwarmRouteWarning;
    }
  | { readonly ok: false; readonly error: string };

/** Outcome of executing `/swarm model ...`, `/swarm effort ...`, or `/swarm routes`. */
export interface SwarmRouteCommandOutcome {
  readonly handled: boolean;
  readonly ok: boolean;
  readonly message: string;
  readonly command?: SwarmRouteCommand;
  readonly warning?: SwarmRouteWarning;
}

const KNOWN_SWARM_ROUTE_ROLES: ReadonlySet<string> = new Set([
  "all",
  "*",
  "coordinator",
  "lead",
  "explore",
  "explorer",
  "researcher",
  "research",
  "implementer",
  "implement",
  "coder",
  "builder",
  "planner",
  "plan",
  "architect",
  "verifier",
  "verify",
  "reviewer",
  "review",
  "tester",
  "test",
  "writer",
  "docs",
  "reader",
  "analyst",
  "security",
  "general",
  "worker",
  "helper",
  "subagent",
]);

function normalizeRouteTarget(raw: string): string {
  return raw.trim().replace(/^@+/u, "").toLowerCase();
}

function isPlausibleSwarmTarget(
  raw: string,
  normalized: string,
  activeWorkers?: ReadonlySet<string>,
): boolean {
  if (KNOWN_SWARM_ROUTE_ROLES.has(normalized)) return true;
  if (raw.trim().startsWith("@")) return true;
  if (activeWorkers !== undefined && (activeWorkers.has(normalized) || activeWorkers.has(raw.trim()))) return true;
  // Indexed worker IDs using a known worker/role prefix (e.g. researcher-1, worker-b, agent-3, helper-blue)
  if (/^(?:agent|worker|helper|member|subagent|researcher|explorer|implementer|verifier|reviewer|planner|architect|tester|writer|analyst)[-_][a-z0-9]+$/u.test(normalized)) return true;
  return false;
}

export class SwarmControls {
  private readonly live = new Set<SocietyTreeControl>();
  private readonly doors = new Map<SocietyTreeControl, JoinSwarm>();
  private readonly routeOverrides = new Map<string, SwarmMemberRouteOverride>();

  /** Set a model (and optional reasoning effort) override for a worker id, role name, or `"all"`. */
  setMemberModel(
    target: string,
    model: string,
    effort?: SwarmEffortLevel | string,
  ): SwarmRouteUpdateResult {
    const key = normalizeRouteTarget(target);
    const trimmedModel = model.trim();
    if (key.length === 0) return { ok: false, error: "Target worker or role name is required." };
    if (trimmedModel.length === 0) return { ok: false, error: "Model id is required." };
    let normalizedEffort: SwarmEffortLevel | undefined;
    if (effort !== undefined) {
      normalizedEffort = normalizeSwarmEffort(effort);
      if (normalizedEffort === undefined) {
        return {
          ok: false,
          error: `Unknown effort "${effort}". Expected minimal|low|medium|high|xhigh|max|off.`,
        };
      }
    }
    const existing = this.routeOverrides.get(key);
    const finalEffort = normalizedEffort ?? existing?.effort;
    const next: SwarmMemberRouteOverride = {
      model: trimmedModel,
      ...(finalEffort !== undefined ? { effort: finalEffort } : {}),
    };
    this.routeOverrides.set(key, next);
    const warning = finalEffort === "max" ? SWARM_MAX_EFFORT_WARNING : undefined;
    return {
      ok: true,
      target: key,
      model: trimmedModel,
      ...(finalEffort !== undefined ? { effort: finalEffort } : {}),
      ...(warning !== undefined ? { warning } : {}),
    };
  }

  /** Set a reasoning effort override for a worker id, role name, or `"all"`, preserving any pinned model. */
  setMemberEffort(target: string, effort: SwarmEffortLevel | string): SwarmRouteUpdateResult {
    const key = normalizeRouteTarget(target);
    if (key.length === 0) return { ok: false, error: "Target worker or role name is required." };
    const normalized = normalizeSwarmEffort(effort);
    if (normalized === undefined) {
      return {
        ok: false,
        error: `Unknown effort "${effort}". Expected minimal|low|medium|high|xhigh|max|off.`,
      };
    }
    const existing = this.routeOverrides.get(key);
    const next: SwarmMemberRouteOverride = {
      ...(existing?.model !== undefined ? { model: existing.model } : {}),
      effort: normalized,
    };
    this.routeOverrides.set(key, next);
    const warning = normalized === "max" ? SWARM_MAX_EFFORT_WARNING : undefined;
    return {
      ok: true,
      target: key,
      ...(next.model !== undefined ? { model: next.model } : {}),
      effort: normalized,
      ...(warning !== undefined ? { warning } : {}),
    };
  }

  /** Clear one worker/role route override, or all overrides when `target` is `"all"` or `"*"`. */
  clearMemberRoute(target: string): boolean {
    const key = normalizeRouteTarget(target);
    if (key === "all" || key === "*") {
      const had = this.routeOverrides.size > 0;
      this.routeOverrides.clear();
      return had;
    }
    return this.routeOverrides.delete(key);
  }

  /** Snapshot of active per-worker / per-role model & effort overrides. */
  getMemberRouteOverrides(): Readonly<Record<string, SwarmMemberRouteOverride>> {
    const out: Record<string, SwarmMemberRouteOverride> = Object.create(null) as Record<
      string,
      SwarmMemberRouteOverride
    >;
    for (const [key, value] of this.routeOverrides) {
      out[key] = { ...value };
    }
    return out;
  }

  /** Resolve a worker's effective model & effort against active controls overrides and role defaults. */
  resolveRouteForMember(input: {
    readonly memberId?: string;
    readonly role?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly baseModel: string;
    readonly baseEffort?: string;
    readonly availableProviders?: readonly SwarmProviderCandidate[];
    readonly implementerModel?: string;
    readonly crossFamilyVerifier?: boolean;
  }): ResolvedSwarmMemberRoute {
    return resolveSwarmMemberRoute({
      ...input,
      overrides: this.getMemberRouteOverrides(),
    });
  }

  /** Parse and apply `/swarm model <worker|role> <model> [effort]` or `/swarm effort <worker|role> <effort>`. */
  applySwarmRouteCommand(
    line: string,
    options?: {
      readonly checkModelCredential?: (model: string) => string | undefined;
      readonly activeWorkers?: ReadonlySet<string>;
    },
  ): SwarmRouteCommandOutcome {
    const command = parseSwarmRouteCommand(line);
    if (command === undefined) {
      const m = /^\/swarms?\s+(model|effort)(?:\s+([\s\S]*))?$/iu.exec(line.trim());
      if (m !== null) {
        const sub = m[1]!.toLowerCase();
        const parts = (m[2] ?? "").trim().split(/\s+/u).filter((t) => t.length > 0);
        if (sub === "effort") {
          if (parts.length === 2) {
            const badEffort = parts[1]!;
            if (normalizeSwarmEffort(badEffort) === undefined) {
              return {
                handled: true,
                ok: false,
                message: `Unknown effort "${badEffort}". Expected minimal|low|medium|high|xhigh|max|off.`,
              };
            }
          }
          return {
            handled: true,
            ok: false,
            message: "Usage: /swarm effort <worker|role|all> <minimal|low|medium|high|xhigh|max|off> (or /swarm effort reset [target]).",
          };
        }
        if (sub === "model") {
          if (parts.length === 3 && normalizeSwarmEffort(parts[2]!) === undefined) {
            return {
              handled: true,
              ok: false,
              message: `Unknown effort "${parts[2]!}". Expected minimal|low|medium|high|xhigh|max|off.`,
            };
          }
          return {
            handled: true,
            ok: false,
            message: "Usage: /swarm model <worker|role|all> <model> [effort] (or /swarm model reset [target]).",
          };
        }
      }
      return { handled: false, ok: false, message: "" };
    }
    switch (command.kind) {
      case "show-routes": {
        if (this.routeOverrides.size === 0) {
          return {
            handled: true,
            ok: true,
            command,
            message:
              "No custom swarm worker routes set (using role defaults: high for implementer/verifier/architect/reviewer/coordinator, medium for researcher, low for explorer/reader/docs).",
          };
        }
        const rows = [...this.routeOverrides.entries()].map(([target, route]) => {
          const details = [
            route.model !== undefined ? `model=${route.model}` : undefined,
            route.effort !== undefined ? `effort=${route.effort}` : undefined,
          ].filter((part): part is string => part !== undefined);
          return `${target}: ${details.join(" · ")}`;
        });
        return { handled: true, ok: true, command, message: rows.join("\n") };
      }
      case "clear-route": {
        const cleared = this.clearMemberRoute(command.target);
        return {
          handled: true,
          ok: true,
          command,
          message: cleared
            ? `Cleared swarm route override for ${command.target}.`
            : `No swarm route override was set for ${command.target}.`,
        };
      }
      case "set-model": {
        const normTarget = normalizeRouteTarget(command.target);
        if (!isPlausibleSwarmTarget(command.target, normTarget, options?.activeWorkers)) {
          return {
            handled: true,
            ok: false,
            command,
            message: `Unknown swarm role or worker "${command.target}". Use "all", an active worker id, or a role (coordinator, explore, researcher, implementer, planner, verifier, reviewer, tester, writer, analyst, general).`,
          };
        }
        const res = this.setMemberModel(command.target, command.model, command.effort);
        if (!res.ok) return { handled: true, ok: false, command, message: res.error };
        const effortPart = res.effort !== undefined ? ` (effort: ${res.effort})` : "";
        const credWarn = options?.checkModelCredential?.(res.model ?? command.model);
        const warnings = [
          res.warning !== undefined ? `Warning: ${res.warning.message}` : undefined,
          credWarn !== undefined ? `Warning: ${credWarn}` : undefined,
        ].filter((w): w is string => w !== undefined);
        const warningPart = warnings.length > 0 ? ` ${warnings.join(" ")}` : "";
        return {
          handled: true,
          ok: true,
          command,
          ...(res.warning !== undefined ? { warning: res.warning } : {}),
          message: `Swarm route updated: ${res.target} -> ${res.model}${effortPart}.${warningPart}`,
        };
      }
      case "set-effort": {
        const normTarget = normalizeRouteTarget(command.target);
        if (!isPlausibleSwarmTarget(command.target, normTarget, options?.activeWorkers)) {
          return {
            handled: true,
            ok: false,
            command,
            message: `Unknown swarm role or worker "${command.target}". Use "all", an active worker id, or a role (coordinator, explore, researcher, implementer, planner, verifier, reviewer, tester, writer, analyst, general).`,
          };
        }
        const res = this.setMemberEffort(command.target, command.effort);
        if (!res.ok) return { handled: true, ok: false, command, message: res.error };
        const modelPart = res.model !== undefined ? ` (model: ${res.model})` : "";
        const warningPart = res.warning !== undefined ? ` Warning: ${res.warning.message}` : "";
        return {
          handled: true,
          ok: true,
          command,
          ...(res.warning !== undefined ? { warning: res.warning } : {}),
          message: `Swarm effort updated: ${res.target} -> ${res.effort}${modelPart}.${warningPart}`,
        };
      }
    }
  }

  /** Lets more agents join the swarm that began last. All of them do, or none, with the reason. */
  readonly join: JoinSwarm = async (parts, options) => {
    const door = this.doors.get([...this.live].at(-1)!);
    return door === undefined ? { ok: false, reason: "no swarm is running" } : door(parts, options);
  };

  /** The controls of one swarm for as long as it works. */
  begin(): {
    readonly control: SocietyTreeControl;
    readonly over: () => void;
    readonly opens: (join: JoinSwarm) => void;
  } {
    const control = createSocietyTreeControl({ actor: "user" });
    this.live.add(control);
    return {
      control,
      over: () => {
        this.live.delete(control);
        this.doors.delete(control);
      },
      opens: (join) => void this.doors.set(control, join),
    };
  }

  /** What the screen takes. `route` is the control of a team that the message itself is routed to. */
  forScreen(route: () => SocietyTreeControl | undefined): TuiSocietyControl {
    const all = (): readonly SocietyTreeControl[] => {
      const own = route();
      return own === undefined ? [...this.live] : [own, ...this.live];
    };
    // A control does nothing and says no to a task that is not its own.
    const whose = (act: (control: SocietyTreeControl) => boolean): boolean => all().some(act);
    const every = (act: (control: SocietyTreeControl) => void): boolean => {
      const now = all();
      for (const control of now) act(control);
      return now.length > 0;
    };
    return {
      available: () => this.live.size > 0 || route() !== undefined,
      pause: (taskId) => whose((control) => control.pause(taskId, `paused ${FROM_THE_BOARD}`)),
      resume: (taskId) => whose((control) => control.resume(taskId, `resumed ${FROM_THE_BOARD}`)),
      stop: (taskId) => whose((control) => control.stop(taskId, `stopped ${FROM_THE_BOARD}`)),
      hold: () => every((control) => control.hold(`held ${FROM_THE_BOARD}`)),
      release: () => every((control) => control.release(`released ${FROM_THE_BOARD}`)),
      steer: async (taskId, note) => {
        for (const control of all()) {
          const outcome = await control.steer(taskId, note);
          if (outcome.status !== "not_running") return outcome;
        }
        return { status: "unavailable" };
      },
    };
  }
}

const PROVIDER_CREDENTIAL_ENV_VARS: Readonly<Record<string, readonly string[]>> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  perplexity: ["PERPLEXITY_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  moonshot: ["MOONSHOT_API_KEY"],
  qwen: ["DASHSCOPE_API_KEY", "QWEN_API_KEY"],
  zai: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
};

/** Return a plain-English warning when a pinned `vendor:model` route lacks credentials for its vendor. */
export function checkSwarmModelCredentialWarning(input: {
  readonly model: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly activeVendor?: string;
  readonly hasRegisteredProvider?: (modelId: string) => boolean;
  readonly hasStoredCredential?: (vendor: string) => boolean;
}): string | undefined {
  const trimmed = input.model.trim();
  if (input.hasRegisteredProvider?.(trimmed) === true) return undefined;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) return undefined;
  const vendor = trimmed.slice(0, colonIdx).trim().toLowerCase();
  if (vendor === "" || vendor === "echo" || vendor === "mock" || vendor === "ollama" || vendor === "lmstudio" || vendor === "gateway") {
    return undefined;
  }
  if (input.activeVendor !== undefined && input.activeVendor.toLowerCase() === vendor) {
    return undefined;
  }
  const env = input.env ?? process.env;
  const envVars = PROVIDER_CREDENTIAL_ENV_VARS[vendor];
  if (envVars !== undefined) {
    const hasEnv = envVars.some((name) => {
      const val = env[name];
      return typeof val === "string" && val.trim().length > 0;
    });
    if (hasEnv) return undefined;
    if (input.hasStoredCredential?.(vendor) === true) return undefined;
    return `no API key or credentials are configured for provider "${vendor}" (set ${envVars[0]} or run omega login ${wordToCopy(vendor, "PROVIDER")}); workers will fall back to the active chat model until configured.`;
  }
  return undefined;
}
