// What exactly is forked (fi-security L04 addendum-1, TRANSPORT-PIN r1): one concern. The TypeScript plan (Node's own
// type stripping; a project's tsx is advice that is never forwarded, an explicit loader preload is refused), the
// descriptor set (fresh stdio pipes, fd3 IPC, optional J06 fd4), the bootstrap packet the worker reads from its argv,
// and the frozen launch snapshot with its one-shot permit. The permit only orders the last revocation check and the fork
// into one synchronous step; spawn.ts issues and consumes it itself, so it is not custody or validation evidence.

import { createHash } from "node:crypto";
import type { StudioTypeScriptLoader } from "@omega/studio-protocol";
import { StudioLaunchRefusal, type StartupStage } from "./launch-policy.js";
import { STUDIO_STRIP_TYPES_NODE, versionAtLeast, type StudioTypeScriptChoice } from "./typescript.js";

export const STUDIO_BOOTSTRAP_SCHEMA = "omega-studio-bootstrap/v1" as const;
/** The single script argument (after the module path, never execArgv) that carries the packet. */
export const STUDIO_BOOTSTRAP_ARGUMENT_PREFIX = "--omega-studio-bootstrap=" as const;

/**
 * Local structural copy of CORE's packet type (boundary/contracts.ts owns it; both sides are tested against the shared
 * fixture boundary/fixtures/bootstrap-packet.v1.json). Paths and flags only: never a key, token or environment value.
 */
export interface StudioBootstrapPacket {
  readonly schema: typeof STUDIO_BOOTSTRAP_SCHEMA;
  readonly generation: number;
  readonly admittedRoots: readonly string[];
  readonly installedRuntimeDir: string;
  readonly permittedStartupTokens: readonly string[];
  readonly hookFreeze: true;
  readonly inspect: boolean;
  readonly workspaceRoot?: string;
}

export interface StudioBootstrapPacketInput {
  readonly generation: number;
  /** The canonical project root, or undefined when it has no real path (installed-runtime.ts studioProjectRoot). */
  readonly projectRoot: string | undefined;
  readonly installedRuntimeDir: string;
  readonly permittedStartupTokens: readonly string[];
  readonly inspect: boolean;
  /** The root of the workspace that names the project as one of its packages (project/workspace-root.ts). */
  readonly workspaceRoot?: string | undefined;
}

/**
 * The packet, keys in the pinned order; admittedRoots holds the canonical project root (left out when there is none) and
 * the installed runtime root, nothing else. A workspace's root comes last, and only when there is one.
 */
export function studioBootstrapPacket(input: StudioBootstrapPacketInput): StudioBootstrapPacket {
  if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
    throw new StudioLaunchRefusal("LAUNCH_GENERATION_REVOKED", "fork", "host", "generation", "A worker start needs the host's generation (an integer from 1).");
  }
  const project = input.projectRoot;
  if (project === undefined || project.trim().length === 0) {
    throw new StudioLaunchRefusal(
      "POLICY_DENIED",
      "fork",
      "host",
      "projectRoot",
      "A worker start requires a canonical project root; refusing to launch with an undefined project root."
    );
  }
  const roots: string[] = project === input.installedRuntimeDir ? [input.installedRuntimeDir] : [project, input.installedRuntimeDir];
  return Object.freeze({
    schema: STUDIO_BOOTSTRAP_SCHEMA,
    generation: input.generation,
    admittedRoots: Object.freeze(roots),
    installedRuntimeDir: input.installedRuntimeDir,
    permittedStartupTokens: Object.freeze([...input.permittedStartupTokens]),
    hookFreeze: true,
    inspect: input.inspect,
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot })
  });
}

/** `--omega-studio-bootstrap=<base64url(JSON)>`. */
export function studioBootstrapArgument(packet: StudioBootstrapPacket): string {
  return `${STUDIO_BOOTSTRAP_ARGUMENT_PREFIX}${Buffer.from(JSON.stringify(packet), "utf8").toString("base64url")}`;
}

export type StudioTypeScriptPlanKind = "native" | "native-advisory";
export interface StudioTypeScriptPlan {
  readonly kind: StudioTypeScriptPlanKind;
  /** The loader the worker is told about: what actually loads TypeScript in it. */
  readonly loader: StudioTypeScriptLoader;
}

/**
 * The worker never starts with a TypeScript loader preload. A project's own tsx (typescript.ts:26, exactly
 * `--import <file: URL>`) is advice only: it is not forwarded and the worker loads TypeScript with Node's built-in
 * stripping. Any other loader flag is an explicit required preload and is refused before fork.
 */
export function studioTypeScriptPlan(choice: StudioTypeScriptChoice, stage: StartupStage, nodeVersion: string = process.versions.node): StudioTypeScriptPlan {
  const native: StudioTypeScriptLoader = versionAtLeast(nodeVersion, STUDIO_STRIP_TYPES_NODE) ? "strip-types" : "none";
  if (choice.execArgv.length === 0) return Object.freeze({ kind: "native", loader: choice.loader === "tsx" ? native : choice.loader });
  const [flag, target] = choice.execArgv;
  if (choice.loader === "tsx" && choice.execArgv.length === 2 && flag === "--import" && target !== undefined && target.startsWith("file:")) {
    return Object.freeze({ kind: "native-advisory", loader: native });
  }
  throw new StudioLaunchRefusal("TYPESCRIPT_PRELOAD_REQUIRED", stage, "options.execArgv", (flag ?? "").split("=")[0] || "(loader)",
    "Studio's worker loads TypeScript with Node's own type stripping and never starts with a loader preload; erasable TypeScript loads as it is.");
}

export type StudioWorkerStdioSlot = "pipe" | "ipc";
/** Fresh fd0-2 pipes and fd3 IPC; one more fresh pipe as fd4 only for J06 observation. No parent descriptor is inherited. */
export function studioWorkerStdio(observed: boolean): readonly StudioWorkerStdioSlot[] {
  return Object.freeze(observed ? ["pipe", "pipe", "pipe", "ipc", "pipe"] : ["pipe", "pipe", "pipe", "ipc"]);
}

export interface LaunchSnapshotInput {
  readonly generationId: string;
  readonly sessionRevision: number;
  readonly execArgv: readonly string[];
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdio: readonly StudioWorkerStdioSlot[];
  readonly observed: boolean;
}

export interface LaunchSnapshot extends LaunchSnapshotInput {
  /** Digest of the frozen inputs (environment values enter only as their own digests). A record only: nothing checks it. */
  readonly sha256: string;
}

/**
 * An opaque one-shot permit for one snapshot. Ordering only: whoever holds a snapshot can issue one (permitLaunch), so it
 * proves no validation or custody. What it gives is that the revocation check and the fork run in one synchronous step.
 */
export interface LaunchPermit {
  readonly launch: "permit";
}

const permits = new WeakMap<LaunchPermit, LaunchSnapshot>();

/** Freezes the exact fork inputs; nothing read after this point can change what is forked. */
export function prepareLaunchSnapshot(input: LaunchSnapshotInput): LaunchSnapshot {
  const env: Record<string, string | undefined> = Object.create(null) as Record<string, string | undefined>;
  for (const name in input.env) env[name] = input.env[name];
  const digestOf = (value: string): string => createHash("sha256").update(value).digest("hex");
  const canonical = JSON.stringify({
    generationId: input.generationId, sessionRevision: input.sessionRevision, execArgv: input.execArgv, args: input.args,
    env: Object.keys(env).sort().map((name) => [name, env[name] === undefined ? null : digestOf(env[name]!)]), stdio: input.stdio, observed: input.observed
  });
  return Object.freeze({
    generationId: input.generationId, sessionRevision: input.sessionRevision, execArgv: Object.freeze([...input.execArgv]), args: Object.freeze([...input.args]),
    env: Object.freeze(env), stdio: Object.freeze([...input.stdio]), observed: input.observed, sha256: digestOf(canonical)
  });
}

/** Issues a permit bound to `snapshot` without checking anything; spawn.ts calls it right before consumeLaunchPermit. */
export function permitLaunch(snapshot: LaunchSnapshot): LaunchPermit {
  const permit: LaunchPermit = Object.freeze({ launch: "permit" });
  permits.set(permit, snapshot);
  return permit;
}

/**
 * Consumes the permit; refuses a reused or foreign permit and a revoked generation. Call it in the same synchronous step
 * as the fork. Its value is that ordering; the permit check itself only catches a reused or mismatched permit.
 */
export function consumeLaunchPermit(permit: LaunchPermit, snapshot: LaunchSnapshot, signal: AbortSignal, stage: StartupStage): void {
  const bound = permits.get(permit);
  permits.delete(permit);
  if (bound !== snapshot) {
    throw new StudioLaunchRefusal("LAUNCH_GENERATION_REVOKED", stage, "host", "launch permit", "This worker start has no valid one-shot permit for its exact inputs.");
  }
  if (signal.aborted) {
    throw new StudioLaunchRefusal("LAUNCH_GENERATION_REVOKED", stage, "host", "generation", "The Studio worker host stopped before this worker was started.");
  }
}
