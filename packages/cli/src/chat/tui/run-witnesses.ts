/**
 * What a run under a benchmark harness writes down about itself: how many tool calls a strict task was allowed, and on which
 * route each message went out. Only a harness that names a file for it gets one; an ordinary chat writes nothing here.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { replaceFileSync } from "../../replace-file.js";
import { BENCHMARK_ROUTE_CHANGED_FAILURE } from "./live-controller-host-failure.js";

export type TuiParityProviderSource = "connect" | "other";

export interface TuiOpenAiAuthRoute {
  /** `unknown` is deliberately distinct from `apiKey`: no route may silently claim OAuth. */
  readonly authMode: "oauth" | "apiKey" | "unknown";
  /** Stable secret-free hash of the OAuth account binding; absent means OAuth is not release-attestable. */
  readonly oauthAccountBinding?: string;
}

export const TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV =
  "TUI_SIM_STRICT_TASK_TOOL_CAP_WITNESS_PATH" as const;
export const TUI_STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL = "omega-strict-task-tool-cap/v1" as const;

export interface StrictTaskToolCapWitnessTarget {
  readonly path: string;
  readonly parentPath: string;
  readonly parentDev: number;
  readonly parentIno: number;
}

function strictTaskWitnessParentIsPrivate(parent: {
  readonly uid: number;
  readonly mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): boolean {
  const owned = typeof process.getuid !== "function" || parent.uid === process.getuid();
  return (
    parent.isDirectory() && !parent.isSymbolicLink() && owned && (parent.mode & 0o777) === 0o700
  );
}

export function strictTaskToolCapWitnessTarget(options: {
  readonly enabled: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
}): StrictTaskToolCapWitnessTarget | undefined {
  if (!options.enabled) return undefined;
  const configured = options.env[TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV]?.trim();
  if (configured === undefined || configured.length === 0) return undefined;
  if (!path.isAbsolute(configured)) {
    throw new Error("A strict task tool-cap witness requires an absolute harness-owned path.");
  }
  try {
    const workspace = realpathSync(options.workspaceRoot);
    const parentPath = realpathSync(path.dirname(configured));
    const parent = lstatSync(parentPath);
    if (!strictTaskWitnessParentIsPrivate(parent)) throw new Error("unsafe-parent");
    const target = path.resolve(parentPath, path.basename(configured));
    const relative = path.relative(workspace, target);
    if (
      relative.length === 0 ||
      (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    ) {
      throw new Error("inside-workspace");
    }
    return {
      path: target,
      parentPath,
      parentDev: parent.dev,
      parentIno: parent.ino,
    };
  } catch {
    throw new Error(
      "A strict task tool-cap witness requires a harness-owned path outside the model workspace.",
    );
  }
}

export function writeStrictTaskToolCapWitness(options: {
  readonly target: StrictTaskToolCapWitnessTarget;
  readonly limit: number;
  readonly admitted: number;
  readonly remaining: number;
  readonly deniedResultCount: number;
}): void {
  let descriptor: number | undefined;
  let directoryDescriptor: number | undefined;
  let temporaryPath: string | undefined;
  let temporaryCreated = false;
  let temporaryDev: number | undefined;
  let temporaryIno: number | undefined;
  let finalPublished = false;
  let finalCommitted = false;
  const unlinkOwned = (candidate: string): void => {
    try {
      const current = lstatSync(candidate);
      if (
        temporaryDev !== undefined &&
        temporaryIno !== undefined &&
        current.dev === temporaryDev &&
        current.ino === temporaryIno
      ) {
        unlinkSync(candidate);
      }
    } catch {
      /* absent or no longer our inode */
    }
  };
  try {
    const before = lstatSync(options.target.parentPath);
    if (
      !strictTaskWitnessParentIsPrivate(before) ||
      before.dev !== options.target.parentDev ||
      before.ino !== options.target.parentIno
    ) {
      throw new Error("parent-changed");
    }
    const bytes = Buffer.from(
      `${JSON.stringify({
        protocol: TUI_STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL,
        limit: options.limit,
        admitted: options.admitted,
        remaining: options.remaining,
        deniedResultCount: options.deniedResultCount,
      })}\n`,
      "utf8",
    );
    const platformOpenConstants = fsConstants as typeof fsConstants & {
      readonly O_CLOEXEC?: number;
      readonly O_DIRECTORY?: number;
    };
    temporaryPath = path.resolve(
      options.target.parentPath,
      `.witness-${process.pid}-${randomUUID()}.tmp`,
    );
    const flags =
      fsConstants.O_RDWR |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (Number.isInteger(fsConstants.O_NOFOLLOW) ? fsConstants.O_NOFOLLOW : 0) |
      (Number.isInteger(platformOpenConstants.O_CLOEXEC) ? platformOpenConstants.O_CLOEXEC! : 0);
    descriptor = openSync(temporaryPath, flags, 0o600);
    temporaryCreated = true;
    const opened = fstatSync(descriptor);
    temporaryDev = opened.dev;
    temporaryIno = opened.ino;
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.size !== 0 ||
      (opened.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && opened.uid !== process.getuid())
    ) {
      throw new Error("unsafe-target");
    }
    let offset = 0;
    while (offset < bytes.length) {
      const writtenBytes = writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (writtenBytes <= 0) throw new Error("witness-write-stalled");
      offset += writtenBytes;
    }
    fsyncSync(descriptor);
    const written = fstatSync(descriptor);
    if (
      !written.isFile() ||
      written.nlink !== 1 ||
      written.dev !== opened.dev ||
      written.ino !== opened.ino ||
      written.size !== bytes.length ||
      (written.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && written.uid !== process.getuid())
    ) {
      throw new Error("target-changed");
    }
    const readback = Buffer.allocUnsafe(bytes.length);
    let readOffset = 0;
    while (readOffset < readback.length) {
      const readBytes = readSync(
        descriptor,
        readback,
        readOffset,
        readback.length - readOffset,
        readOffset,
      );
      if (readBytes <= 0) throw new Error("witness-readback-stalled");
      readOffset += readBytes;
    }
    const validated = fstatSync(descriptor);
    if (
      !readback.equals(bytes) ||
      validated.dev !== written.dev ||
      validated.ino !== written.ino ||
      validated.size !== written.size ||
      validated.mtimeMs !== written.mtimeMs ||
      validated.ctimeMs !== written.ctimeMs
    ) {
      throw new Error("witness-readback-invalid");
    }
    closeSync(descriptor);
    descriptor = undefined;
    const staged = lstatSync(temporaryPath);
    const publishingParent = lstatSync(options.target.parentPath);
    if (
      !strictTaskWitnessParentIsPrivate(publishingParent) ||
      publishingParent.dev !== options.target.parentDev ||
      publishingParent.ino !== options.target.parentIno ||
      staged.isSymbolicLink() ||
      !staged.isFile() ||
      staged.nlink !== 1 ||
      staged.dev !== opened.dev ||
      staged.ino !== opened.ino ||
      staged.size !== bytes.length ||
      staged.mtimeMs !== written.mtimeMs ||
      staged.ctimeMs !== written.ctimeMs
    ) {
      throw new Error("witness-raced");
    }
    // Hard-link publication is atomic, same-directory, and no-replace: EEXIST cannot overwrite a
    // stale target. Until the staging link is removed below, nlink=2 makes the final name invalid
    // to the harness even though the fully fsynced inode has already passed byte-for-byte checks.
    linkSync(temporaryPath, options.target.path);
    finalPublished = true;
    const linked = lstatSync(options.target.path);
    if (
      !linked.isFile() ||
      linked.isSymbolicLink() ||
      linked.dev !== opened.dev ||
      linked.ino !== opened.ino ||
      linked.nlink !== 2 ||
      linked.size !== bytes.length ||
      (linked.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && linked.uid !== process.getuid())
    ) {
      throw new Error("witness-commit-invalid");
    }
    const directoryFlags =
      fsConstants.O_RDONLY |
      (Number.isInteger(platformOpenConstants.O_DIRECTORY)
        ? platformOpenConstants.O_DIRECTORY!
        : 0) |
      (Number.isInteger(platformOpenConstants.O_CLOEXEC) ? platformOpenConstants.O_CLOEXEC! : 0);
    directoryDescriptor = openSync(options.target.parentPath, directoryFlags);
    const openedDirectory = fstatSync(directoryDescriptor);
    if (
      !openedDirectory.isDirectory() ||
      openedDirectory.dev !== options.target.parentDev ||
      openedDirectory.ino !== options.target.parentIno
    ) {
      throw new Error("witness-parent-raced");
    }
    fsyncSync(directoryDescriptor);
    closeSync(directoryDescriptor);
    directoryDescriptor = undefined;
    // Removing the staging name is the commit point. Every fallible validation/fsync operation is
    // complete while the final inode still has nlink=2 (which the harness rejects). Once this
    // succeeds the final is valid and this function must not report failure.
    unlinkSync(temporaryPath);
    temporaryPath = undefined;
    temporaryCreated = false;
    finalCommitted = true;
    try {
      directoryDescriptor = openSync(options.target.parentPath, directoryFlags);
      fsyncSync(directoryDescriptor);
      closeSync(directoryDescriptor);
      directoryDescriptor = undefined;
    } catch {
      if (directoryDescriptor !== undefined) {
        try {
          closeSync(directoryDescriptor);
        } catch {
          /* post-commit durability observation only */
        }
        directoryDescriptor = undefined;
      }
    }
  } catch {
    if (finalPublished && !finalCommitted) {
      // Never remove the staging link after a failed publication: if final-name cleanup itself
      // fails, keeping nlink=2 makes the visible artifact fail closed in the harness validator.
      unlinkOwned(options.target.path);
    } else if (temporaryPath !== undefined && temporaryCreated) {
      unlinkOwned(temporaryPath);
    }
    throw new Error("The strict task tool-cap witness could not be persisted.");
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        /* best-effort descriptor cleanup */
      }
    }
    if (directoryDescriptor !== undefined) {
      try {
        closeSync(directoryDescriptor);
      } catch {
        /* best-effort descriptor cleanup */
      }
    }
    if (!finalPublished && temporaryPath !== undefined && temporaryCreated)
      unlinkOwned(temporaryPath);
  }
}

export const TUI_RUNTIME_ROUTE_WITNESS_ENV = "OMEGA_TUI_RUNTIME_ROUTE_WITNESS_OUT" as const;
export const TUI_RUNTIME_ROUTE_WITNESS_KIND = "omega-tui-runtime-route-witness/v1" as const;
/**
 * v2 — the witness attests the ORDERED HISTORY of provider routes that actually served a
 * dispatch: `routes[0]` is the launch route, and each later entry is an automatic-failover route
 * the controller attested before the retried pass dispatched on it. Every entry carries the full
 * provider identity; the launch entry keeps `backend` as the launch-REQUESTED name.
 */
export const TUI_RUNTIME_ROUTE_WITNESS_KIND_V2 = "omega-tui-runtime-route-witness/v2" as const;
const TUI_SIM_CAMPAIGN_ID_ENV = "TUI_SIM_CAMPAIGN_ID" as const;
const TUI_SIM_CAMPAIGN_ID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export interface TuiRuntimeRouteWitnessRoute {
  readonly backend: string;
  readonly provider: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly providerSource: TuiParityProviderSource;
  readonly authMode: TuiOpenAiAuthRoute["authMode"];
  readonly oauthAccountBinding?: string;
}

const TUI_RUNTIME_ROUTE_WITNESS_ROUTE_KEYS = 8 as const;

/** One canonical serialization per route identity — also the failover-attestation key. */
export function tuiRuntimeRouteWitnessRouteKey(route: TuiRuntimeRouteWitnessRoute): string {
  return JSON.stringify(route);
}

/**
 * Structural equality with a fixed key order AND an exact key-set check, so a persisted entry
 * with a field added, removed, or flipped never silently equals the attested in-memory history.
 */
function tuiRuntimeRouteWitnessRouteEquals(a: unknown, b: TuiRuntimeRouteWitnessRoute): boolean {
  if (typeof a !== "object" || a === null || Array.isArray(a)) return false;
  const keys = Object.keys(a);
  if (
    keys.length !==
    ("oauthAccountBinding" in b
      ? TUI_RUNTIME_ROUTE_WITNESS_ROUTE_KEYS
      : TUI_RUNTIME_ROUTE_WITNESS_ROUTE_KEYS - 1)
  )
    return false;
  const candidate = a as Record<string, unknown>;
  return (
    candidate.backend === b.backend &&
    candidate.provider === b.provider &&
    candidate.providerId === b.providerId &&
    candidate.model === b.model &&
    candidate.reasoningEffort === b.reasoningEffort &&
    candidate.providerSource === b.providerSource &&
    candidate.authMode === b.authMode &&
    (b.oauthAccountBinding === undefined
      ? !("oauthAccountBinding" in candidate)
      : candidate.oauthAccountBinding === b.oauthAccountBinding)
  );
}

/**
 * Controller-owned witness state. `history` is the attested dispatch-route sequence this session;
 * `attestedFailoverRoutes` holds the canonical keys of routes an automatic failover JUST bound or
 * restored, each consumed by the next dispatch that records it. Both are mutated only by
 * `writeTuiRuntimeRouteWitness` (history append / attestation consumption) and by the failover
 * path's attestation helper.
 */
export interface TuiRuntimeRouteWitnessState {
  readonly history: TuiRuntimeRouteWitnessRoute[];
  readonly attestedFailoverRoutes: Set<string>;
}

export function createTuiRuntimeRouteWitnessState(): TuiRuntimeRouteWitnessState {
  return { history: [], attestedFailoverRoutes: new Set() };
}

/**
 * Bind a benchmark turn to the provider route the live controller actually constructed. Unlike
 * campaign labels, these values are read at the provider-dispatch boundary after setup commands
 * (including `/effort`) have been applied. `backend` is the launch-REQUESTED name (`--backend`
 * verbatim, e.g. "codex") — the campaign declares that route — while `provider`, `providerId`,
 * `providerSource`, and `authMode` carry the RESOLVED dispatch identity (e.g. the openai vendor
 * behind the codex alias). Repeated internal passes may reuse the artifact only when the active
 * route remains identical; a route CHANGE is accepted only when the failover path attested the
 * new route first, and is recorded by appending it to the v2 `routes` history — the existing
 * artifact must always be exactly a prefix of the attested history, so the write-once tamper
 * check is preserved, not weakened.
 */
export function writeTuiRuntimeRouteWitness(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly backend: string;
  readonly provider: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly providerSource: TuiParityProviderSource;
  readonly authRoute: TuiOpenAiAuthRoute;
  readonly state: TuiRuntimeRouteWitnessState;
}): void {
  const configuredTarget = options.env[TUI_RUNTIME_ROUTE_WITNESS_ENV]?.trim();
  if (configuredTarget === undefined || configuredTarget.length === 0) return;
  const campaignId = options.env[TUI_SIM_CAMPAIGN_ID_ENV]?.trim().toLowerCase() ?? "";
  if (!path.isAbsolute(configuredTarget) || !TUI_SIM_CAMPAIGN_ID_PATTERN.test(campaignId)) {
    throw new Error(
      "Benchmark runtime route witness requires an absolute owner path and UUIDv4 campaign identity.",
    );
  }
  const route: TuiRuntimeRouteWitnessRoute = {
    backend: options.backend,
    provider: options.provider,
    providerId: options.providerId,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    providerSource: options.providerSource,
    authMode: options.authRoute.authMode,
    ...(options.authRoute.oauthAccountBinding === undefined
      ? {}
      : { oauthAccountBinding: options.authRoute.oauthAccountBinding }),
  };
  const { history, attestedFailoverRoutes } = options.state;
  const last = history.length === 0 ? undefined : history[history.length - 1]!;
  if (last === undefined) {
    history.push(route);
  } else if (!tuiRuntimeRouteWitnessRouteEquals(route, last)) {
    // A route change at the dispatch boundary is legitimate ONLY when the automatic-failover path
    // attested this exact route (a fresh bind, or a rollback restoring the original). Anything
    // else keeps the v1 failure: the benchmark route changed after its first provider dispatch.
    if (!attestedFailoverRoutes.delete(tuiRuntimeRouteWitnessRouteKey(route))) {
      throw new Error(BENCHMARK_ROUTE_CHANGED_FAILURE);
    }
    history.push(route);
  }
  const witness =
    history.length === 1
      ? {
          kind: TUI_RUNTIME_ROUTE_WITNESS_KIND,
          phase: "pre-provider" as const,
          source: "live-controller-constructed-route" as const,
          campaignId,
          route: history[0],
        }
      : {
          kind: TUI_RUNTIME_ROUTE_WITNESS_KIND_V2,
          phase: "pre-provider" as const,
          source: "live-controller-constructed-route" as const,
          campaignId,
          routes: [...history],
        };
  const serialized = `${JSON.stringify(witness)}\n`;
  const target = path.resolve(configuredTarget);
  if (!existsSync(target)) {
    writeFileSync(target, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return;
  }
  // The persisted artifact must be EXACTLY the previously recorded prefix of the attested
  // history: a rewritten, reordered, extended, or corrupted file keeps the tamper failure.
  let persistedRoutes: readonly unknown[];
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
    const record = parsed as Record<string, unknown>;
    const wellFormed =
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      record.phase === "pre-provider" &&
      record.source === "live-controller-constructed-route" &&
      record.campaignId === campaignId;
    if (!wellFormed) throw new Error("witness-shape");
    if (record.kind === TUI_RUNTIME_ROUTE_WITNESS_KIND) {
      persistedRoutes = [record.route];
    } else if (
      record.kind === TUI_RUNTIME_ROUTE_WITNESS_KIND_V2 &&
      Array.isArray(record.routes) &&
      record.routes.length > 0
    ) {
      persistedRoutes = record.routes as readonly unknown[];
    } else {
      throw new Error("witness-kind");
    }
  } catch {
    throw new Error(BENCHMARK_ROUTE_CHANGED_FAILURE);
  }
  const isRecordedPrefix =
    persistedRoutes.length <= history.length &&
    persistedRoutes.every((entry, index) =>
      tuiRuntimeRouteWitnessRouteEquals(entry, history[index]!),
    );
  if (!isRecordedPrefix) {
    throw new Error(BENCHMARK_ROUTE_CHANGED_FAILURE);
  }
  if (persistedRoutes.length === history.length) return; // already attests the full history
  // Append the newly attested failover route(s) atomically: same-directory temp + rename keeps a
  // concurrent reader on either the complete old witness or the complete new one, never a partial.
  const temporary = path.join(path.dirname(target), `.witness-${process.pid}-${randomUUID()}.tmp`);
  writeFileSync(temporary, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
  replaceFileSync(temporary, target);
}
