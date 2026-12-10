// Omega Agent Harness OS - command routes for the harness's built-in command oracle.
//
// The harness registers ONE strong command oracle on its reality harness. By default it spawns the
// subject's argv on the host. A caller that owns a sandbox workspace (runGovernedCommand, ctx.verify)
// opens a ROUTE: an executor bound to that workspace. The subject names the route in
// `metadata.commandRoute`, and the oracle runs the argv through that executor instead of the host.
// Routes are internal plumbing: they are keyed by the reality handle, so the public `HarnessOs` shape
// does not change, and the route id recorded in the receipt metadata is evidence of where it ran.

import { createId } from "../../id.js";
import type { CommandExec, CommandSpec, RealityCommandExecResult, RealityHarnessHandle } from "../reality/types.js";
import { spawnCommandExec } from "../reality/command-oracle.js";

/** The subject metadata key that names a command route. */
export const COMMAND_ROUTE_METADATA_KEY = "commandRoute";

/** One open route; `close()` is idempotent. */
export interface CommandRoute {
  readonly id: string;
  close(): void;
}

/** The routing table one harness's command oracle reads. */
export interface CommandRouter {
  /** Open a route that runs commands through `exec` until it is closed. */
  open(exec: CommandExec, label?: string): CommandRoute;
  /** Resolve a subject's argv (and the route it names) for the command oracle. */
  commandOf(ctx: { readonly subject: { readonly metadata?: Record<string, unknown> } }): RoutedCommandSpec | undefined;
  /** The oracle executor: a named, open route, else the host spawn. */
  exec: CommandExec;
}

/** A command spec that may carry the route it must run through. */
export interface RoutedCommandSpec extends CommandSpec {
  readonly route?: string;
}

const routers = new WeakMap<RealityHarnessHandle, CommandRouter>();

/** Create a router; `bindCommandRouter` attaches it to a reality handle so the SDK can find it. */
export function createCommandRouter(): CommandRouter {
  const routes = new Map<string, CommandExec>();
  return {
    open(exec, label) {
      const id = createId(`route-${(label ?? "sandbox").replace(/[^A-Za-z0-9_-]+/g, "_")}`);
      routes.set(id, exec);
      return { id, close: () => void routes.delete(id) };
    },
    commandOf(ctx) {
      const metadata = ctx.subject.metadata;
      const command = metadata?.command;
      if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string")) {
        return undefined;
      }
      const cwd = typeof metadata?.cwd === "string" ? metadata.cwd : undefined;
      const route = metadata?.[COMMAND_ROUTE_METADATA_KEY];
      return {
        command: command as string[],
        ...(cwd !== undefined ? { cwd } : {}),
        ...(typeof route === "string" ? { route } : {})
      };
    },
    exec(spec, opts): Promise<RealityCommandExecResult> {
      const route = (spec as RoutedCommandSpec).route;
      if (route === undefined) return spawnCommandExec(spec, opts);
      const routed = routes.get(route);
      if (routed === undefined) {
        // A named route that is closed (or never existed) must never fall back to the host.
        return Promise.resolve({
          exitCode: 127,
          stdout: "",
          stderr: `command route ${route} is not open`,
          terminationReason: "spawn_error",
          durationMs: 0,
          truncated: false
        });
      }
      return routed(spec, opts);
    }
  };
}

/** Attach `router` to `reality` (one router per harness). */
export function bindCommandRouter(reality: RealityHarnessHandle, router: CommandRouter): void {
  routers.set(reality, router);
}

/** The router bound to `reality`, if the harness created one. */
export function commandRouterOf(reality: RealityHarnessHandle): CommandRouter | undefined {
  return routers.get(reality);
}
