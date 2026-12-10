// The worker's public entry surface: the loaded-project types, the shipped user notice and the qualified claim
// (constants only), and a public loadWorkerProject that refuses. Executable project loading belongs to the private
// protected-worker path (protected-entries.ts over boundary/protected-project-loader.ts), which takes its authority
// only from the bootstrap capability; no caller object, URL or callback is a worker ticket.

import type { WorkflowRunStore } from "@omega/core";
import type { StudioTypeScriptLoader } from "@omega/studio-protocol";
import { StudioBoundaryRefusal } from "../boundary/contracts.js";
import type { StudioWorkflowFixture } from "../server.js";
import type { StudioWorkerProject, StudioWorkerTarget } from "./messages.js";

/** A `--workflow` module's own run store, as the worker holds it. */
export type StudioWorkerModuleStore = WorkflowRunStore & { close?: () => void | Promise<void> };

export interface LoadedWorkerProject {
  readonly description: StudioWorkerProject;
  /** What the worker runs, by entry id. */
  readonly fixtures: ReadonlyMap<string, StudioWorkflowFixture>;
  readonly store?: StudioWorkerModuleStore;
}

/**
 * The shipped user notice: the single production source of REQUIRED-DISCLOSURE-r2 requiredVerbatim (main-owned
 * wording). The protected load path writes it before any project module runs.
 */
export const STUDIO_BOUNDARY_DISCLOSURE: string = "Studio runs your project's code with your user account's files, network and environment (including model API keys); it removes only Omega's own platform credentials. It is not a sandbox; open only projects you trust.";

/**
 * The qualified claim (D2 PART-D2-WORDING parts, ledger L09 C1+ and the fi-security L04 addition, verbatim). Every
 * scope qualification travels together. It is a candidate statement, not a declaration that profile qualification
 * or public coverage passed (D2 publicationBlock DO_NOT_PUBLISH_AS_ACHIEVED): no production path emits it.
 */
export const STUDIO_BOUNDARY_CLAIM: string = [
  "For supported protected-worker profiles, Studio-initiated import/require loads, including static/dynamic imports, createRequire, package conditions, transitive user/core dependencies, entries and companions, are mediated by a bootstrap-installed broker. The broker admits by canonical final location in the parent-admitted project root or CLI-realpath-derived installed Omega runtime directory, or as a node: builtin, and returns exactly the verified source bytes for file loads. Independent guards remain.",
  "The claim states that admission is BY LOCATION, not content: a file written into the project root at runtime and then imported is admitted; that residual is named under FIX-RUNTIME-BOUNDARY-2; the static sink rule still FAILs model/HTTP-origin import arguments.",
  "The admission claim applies only while the installed Omega runtime is not modified during the session. The builtins-only worker-main bootstrap installs the broker and hook freeze before importing worker-runtime and any project/config module. Bootstrap race/closure is UNKNOWN; FS-02 and INFOFLOW-r1-002 remain disclosed residuals. Optional manifest-hash comparison detects accidents, not attestation or concurrent mutation.",
  "The protected worker never evaluates a preload: initial fork, restart and session env updates refuse executable startup options. The omega dev CLI checks its own process.execArgv and NODE_OPTIONS before starting the server or any worker, and refuses with a typed option-naming error. A preload injected by the user launcher into the CLI Node process itself runs BEFORE Studio can refuse it; this CLI-side evaluation is disclosed, not covered by the worker-only no-preload promise.",
  "The omega dev startup self-check is a safety net, not a boundary: a preload injected by the launcher runs first and can rewrite process.env or execArgv or patch the check. Studio's guarantees assume the omega process itself runs no injected code.",
  "Where enforceable hook freeze is unavailable, the qualified admission claim holds until user code registers a hook; a run where that happens is marked BOUNDARY_YIELDED. Detection marks it before the next Studio load and revokes protected success. A user hook can affect later Studio-initiated loads under the permitted main_C5 residual; unknown profiles are refused. Disclosure is never a passing prevention test.",
  "Already-admitted user code may use vm, eval, new Function, create native worker threads, spawn child processes and register hooks; these actions are outside the narrowed claim under FIX-RUNTIME-BOUNDARY-2. Studio-initiated thread helpers are refused before evaluation; functional support is a separate protected-process route, not an admitted-thread guarantee.",
  STUDIO_BOUNDARY_DISCLOSURE,
  "FD hygiene is UNPROVEN until C-FD passes on E2B for exact production bytes/runtime: fresh fd0-2 pipes, fd3 IPC and optional sole J06 fd4. File/socket reachability is NOT MET under FIX-RUNTIME-BOUNDARY-2; no operator socket authority beyond J06 is supplied."
].join(" ");

export interface StudioBoundaryResiduals {
  readonly owner: "FIX-RUNTIME-BOUNDARY-2";
  readonly classification: "RESIDUAL_DISCLOSURE";
  readonly prevention: "NOT_CLAIMED";
  readonly fileSocketReachability: "NOT_MET";
  readonly bootstrapRaceClosure: "UNKNOWN";
  readonly nativeThread: {
    readonly initiator: string;
    readonly line: number;
    readonly sha256: string;
  };
  readonly hooks: {
    readonly owner: "main_C5";
    readonly mayAffectLaterStudioLoads: true;
    readonly yielded: "BOUNDARY_YIELDED";
  };
}

/** Evidence classification, deliberately separate from prevention or admission success (ledger L07a, L08). */
export const STUDIO_BOUNDARY_RESIDUALS: StudioBoundaryResiduals = Object.freeze({
  owner: "FIX-RUNTIME-BOUNDARY-2", classification: "RESIDUAL_DISCLOSURE", prevention: "NOT_CLAIMED",
  fileSocketReachability: "NOT_MET", bootstrapRaceClosure: "UNKNOWN",
  nativeThread: Object.freeze({
    initiator: "packages/studio/src/boundary/fixtures/user-thread-factory.mjs", line: 4,
    sha256: "9d75cf809d2bca3befeef060e0838d99bea676916423b261b3e7855f747d1a21"
  } as const),
  hooks: Object.freeze({ owner: "main_C5", mayAffectLaterStudioLoads: true, yielded: "BOUNDARY_YIELDED" } as const)
} as const);

/**
 * Kept for source compatibility; public callers cannot perform executable loading. It refuses (a rejected promise)
 * before reading the target, the loader or the callback, and never invokes any of them.
 */
export function loadWorkerProject(
  _target: StudioWorkerTarget, _loader: StudioTypeScriptLoader, _announceSecrets?: (values: readonly string[]) => Promise<void>
): Promise<LoadedWorkerProject> {
  return Promise.reject(new StudioBoundaryRefusal("NO_WORKER_AUTHORITY", "unbound", "project",
    "Executable project loading needs the protected worker's private authority; a public caller cannot load a project."));
}
