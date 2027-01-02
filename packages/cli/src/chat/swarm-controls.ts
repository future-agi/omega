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

function normalizeRouteTarget(raw: string): string {
  return raw.trim().replace(/^@+/u, "").toLowerCase();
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

  /** Resolve a worker's effective model & effort against active controls overrides and Law 8 defaults. */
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
  applySwarmRouteCommand(line: string): SwarmRouteCommandOutcome {
    const command = parseSwarmRouteCommand(line);
    if (command === undefined) {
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
              "No custom swarm worker routes set (using Law 8 defaults: high for implementer/verifier/architect/reviewer/coordinator, medium for researcher, low for explorer/reader/docs).",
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
        const res = this.setMemberModel(command.target, command.model, command.effort);
        if (!res.ok) return { handled: true, ok: false, command, message: res.error };
        const effortPart = res.effort !== undefined ? ` (effort: ${res.effort})` : "";
        const warningPart = res.warning !== undefined ? ` Warning: ${res.warning.message}` : "";
        return {
          handled: true,
          ok: true,
          command,
          ...(res.warning !== undefined ? { warning: res.warning } : {}),
          message: `Swarm route updated: ${res.target} -> ${res.model}${effortPart}.${warningPart}`,
        };
      }
      case "set-effort": {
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
