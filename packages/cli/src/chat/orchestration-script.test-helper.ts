/**
 * Test support for the orchestration-script tests: a fake lane launcher, a roster, and a run helper that loads the
 * modules under test lazily, so a missing module fails each test by name. No model or provider is ever called.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { InMemoryOmegaDurableTaskJournalStore, type JsonValue, type OmegaDurableTaskJournalStore } from "@omega/core";
import { CHAT_SUBAGENTS, type ChatSubAgentDescriptor } from "./subagents.js";
import type { OrchestrationLaneLauncher, OrchestrationLaneOutcome, OrchestrationLaneRequest } from "./orchestration-script-lanes.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import type { OrchestrationRunHandle, OrchestrationRunSnapshot } from "./orchestration-script-run.js";
import type { OrchestrationScriptLimits } from "./orchestration-script-limits.js";

const PINNED_IMAGE = "node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e";
const findSystem = (name: string): string | undefined =>
  ["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"].map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate));

/** Probe the test machine independently of the production resolver so a resolver regression fails the test. */
export function hasRealOrchestrationLauncher(): boolean {
  if (process.platform !== "linux") return false;
  const docker = findSystem("docker");
  if (docker !== undefined && spawnSync(docker, ["image", "inspect", PINNED_IMAGE], { stdio: "ignore", timeout: 20_000 }).status === 0) return true;
  const bwrap = findSystem("bwrap");
  return bwrap !== undefined && spawnSync(bwrap, ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore", timeout: 20_000 }).status === 0;
}

/** The built-in researcher and coder, a read-only workspace agent and a write-scoped one. */
export const TEST_ROSTER: readonly ChatSubAgentDescriptor[] = [
  ...CHAT_SUBAGENTS,
  { id: "scout", name: "Scout", scope: "read-only", instructions: "Read files and report what you found.", source: "workspace" },
  { id: "editor", name: "Editor", scope: "all", toolNames: ["write_file"], instructions: "Edit files.", source: "workspace" }
];

export const RUN_A = "osr-aaaaaaaaaaaaaaaa";
export const RUN_B = "osr-bbbbbbbbbbbbbbbb";
export const RUN_C = "osr-cccccccccccccccc";

export interface FakeOpenLane {
  readonly request: OrchestrationLaneRequest;
  readonly signal: AbortSignal;
  settle(outcome?: OrchestrationLaneOutcome): void;
}

/**
 * Records every launch and the peak number of lanes in flight. `auto` answers each lane after a short timer with
 * `respond` (default: succeeded with `answer:<prompt>`); `manual` keeps lanes open until the test settles them.
 * An aborted lane settles as cancelled.
 */
export class FakeLaneLauncher implements OrchestrationLaneLauncher {
  readonly launches: OrchestrationLaneRequest[] = [];
  readonly open: FakeOpenLane[] = [];
  inFlight = 0;
  peak = 0;

  constructor(private readonly options: {
    readonly mode?: "auto" | "manual";
    readonly respond?: (request: OrchestrationLaneRequest) => OrchestrationLaneOutcome;
    readonly delayMs?: number;
  } = {}) {}

  launch(request: OrchestrationLaneRequest, signal: AbortSignal): Promise<OrchestrationLaneOutcome> {
    this.launches.push(request);
    this.inFlight += 1;
    this.peak = Math.max(this.peak, this.inFlight);
    return new Promise<OrchestrationLaneOutcome>((resolve) => {
      let done = false;
      const finish = (outcome: OrchestrationLaneOutcome): void => {
        if (done) return;
        done = true;
        this.inFlight -= 1;
        const index = this.open.indexOf(lane);
        if (index >= 0) this.open.splice(index, 1);
        resolve(outcome);
      };
      const lane: FakeOpenLane = {
        request,
        signal,
        settle: (outcome) => finish(outcome ?? this.answer(request))
      };
      signal.addEventListener("abort", () => finish({ status: "cancelled", error: "lane aborted" }), { once: true });
      if ((this.options.mode ?? "auto") === "manual") {
        this.open.push(lane);
        return;
      }
      setTimeout(() => finish(this.answer(request)), this.options.delayMs ?? 2);
    });
  }

  /** Settle the open lane whose prompt is `prompt`. */
  settlePrompt(prompt: string, outcome?: OrchestrationLaneOutcome): void {
    const lane = this.open.find((candidate) => candidate.request.prompt === prompt);
    if (lane === undefined) throw new Error(`no open lane for ${prompt}; open: ${this.open.map((item) => item.request.prompt).join(", ")}`);
    lane.settle(outcome);
  }

  private answer(request: OrchestrationLaneRequest): OrchestrationLaneOutcome {
    return this.options.respond?.(request) ?? { status: "succeeded", text: `answer:${request.prompt}`, laneTaskId: `bg-${this.launches.indexOf(request) + 1}` };
  }
}

/** A launcher that must not be used: every call is counted and throws. */
export function throwingLauncher(): OrchestrationLaneLauncher & { readonly calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    launch(): Promise<OrchestrationLaneOutcome> {
      calls += 1;
      throw new Error("the launcher must not be called on replay");
    }
  };
}

/** Polls `condition` until it holds, failing after `timeoutMs`. */
export async function waitUntil(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export interface TestRunInput {
  readonly script: string;
  readonly args?: JsonValue;
  readonly runId?: string;
  readonly launcher: OrchestrationLaneLauncher;
  readonly journal?: OmegaDurableTaskJournalStore;
  readonly limits?: Partial<Pick<OrchestrationScriptLimits, "maxConcurrency" | "maxAgents" | "maxItems" | "stepTimeoutMs">>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly retryFailed?: boolean;
  readonly host?: OrchestrationInterpreterHost;
  readonly skipScan?: boolean;
  readonly roster?: readonly ChatSubAgentDescriptor[];
  readonly signal?: AbortSignal;
  /** Further fields passed to startOrchestrationRun as given (approval, resume, lockPath, getRoster). */
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Starts a run on the inline host (unless `host` is given) with an in-memory journal (unless `journal` is given). */
export async function startTestRun(input: TestRunInput): Promise<{ readonly handle: OrchestrationRunHandle; readonly journal: OmegaDurableTaskJournalStore }> {
  const [{ startOrchestrationRun }, { createInlineInterpreterHost }, { resolveOrchestrationScriptLimits }] = await Promise.all([
    import("./orchestration-script-run.js"),
    import("./orchestration-script-inline-host.test-helper.js"),
    import("./orchestration-script-limits.js")
  ]);
  const journal = input.journal ?? new InMemoryOmegaDurableTaskJournalStore();
  const handle = await startOrchestrationRun({
    script: input.script,
    args: input.args ?? null,
    runId: input.runId ?? RUN_A,
    limits: resolveOrchestrationScriptLimits(input.env ?? {}, input.limits),
    retryFailed: input.retryFailed ?? true,
    roster: input.roster ?? TEST_ROSTER,
    launcher: input.launcher,
    journal,
    host: (Object.hasOwn(input, "host") ? input.host : undefined) ?? createInlineInterpreterHost(),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.skipScan === true ? { unsafeSkipStaticScanForTests: true } : {}),
    ...(input.extra ?? {})
  });
  return { handle, journal };
}

/** Runs a script to its end and returns the final snapshot. */
export async function runTestScript(input: TestRunInput): Promise<OrchestrationRunSnapshot> {
  const { handle } = await startTestRun(input);
  return await handle.settled;
}

/** The first evaluation of a script, read straight from an interpreter host the way the run driver reads it. */
export interface TestRealmStart {
  readonly status: "running" | "done" | "failed";
  readonly reason?: string;
  /** `name: message`, as a run snapshot spells it. */
  readonly error?: string;
}

/**
 * Opens `host` (default: inline) and starts `script` without the run driver, so no gate of the driver runs: the
 * realm's own handling is what the result shows. A host error is reported by its code, as a run reports it.
 */
export async function startTestRealm(input: {
  readonly script: string;
  readonly host?: OrchestrationInterpreterHost;
  readonly limits?: TestRunInput["limits"];
  readonly roster?: readonly ChatSubAgentDescriptor[];
}): Promise<TestRealmStart> {
  const [{ createInlineInterpreterHost }, { OrchestrationHostError }, { resolveOrchestrationScriptLimits }] = await Promise.all([
    import("./orchestration-script-inline-host.test-helper.js"),
    import("./orchestration-script-host.js"),
    import("./orchestration-script-limits.js")
  ]);
  const host = (Object.hasOwn(input, "host") ? input.host : undefined) ?? createInlineInterpreterHost();
  const roster = (input.roster ?? TEST_ROSTER).map((descriptor) => ({ id: descriptor.id, allowed: descriptor.scope === "read-only" }));
  let session: Awaited<ReturnType<OrchestrationInterpreterHost["open"]>> | undefined;
  try {
    session = await host.open({ script: input.script, args: null, limits: resolveOrchestrationScriptLimits({}, input.limits), roster });
    const state = await session.start();
    return {
      status: state.status,
      ...(state.reason !== undefined ? { reason: state.reason } : {}),
      ...(state.error !== undefined ? { error: `${state.error.name}: ${state.error.message}` } : {})
    };
  } catch (error) {
    if (error instanceof OrchestrationHostError) return { status: "failed", reason: error.code, error: error.message };
    return { status: "failed", reason: "engine_error", error: error instanceof Error ? error.message : String(error) };
  } finally {
    session?.dispose();
  }
}
