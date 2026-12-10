// Dev only: writes made-up runs into a local Studio dev store so the run list, the run analytics route and the Monitor
// have days of data to show. It writes through the store's own seams, as a run Studio executes does: the run index
// (start, then settle), the run event log (step and `studio.model.called` events, priced by the store's price table),
// the run's entry link, and feedback items. Each run's times are chosen, not read from a clock. It refuses unless
// OMEGA_STUDIO_DEV_SEED=1 is set, and refuses anything but a SQLite file (a run store URL is a deployment's store).

import { randomBytes } from "node:crypto";
import path from "node:path";
import { createId, type AgentWorkflow, type AgentWorkflowStreamEvent, type JsonObject } from "@omega/core";
import { parseStudioRunFeedbackRequest, STUDIO_MODEL_CALL_EVENT_KIND, type StudioModelCall, type StudioRunStatus } from "@omega/studio-protocol";
import { pricedCallEvent } from "../prices/priced-event.js";
import { StudioPriceBook } from "../prices/price-book.js";
import { newFeedback } from "../runs/feedback.js";
import { studioRunFeedback } from "../runs/feedback-store.js";
import type { StudioRunOwner } from "../runs/run-index.js";
import { StudioDevStore } from "../store/dev-store.js";

/** The switch the seed needs: exactly "1". */
export const STUDIO_DEV_SEED_ENV = "OMEGA_STUDIO_DEV_SEED";
export const STUDIO_DEV_SEED_USAGE =
  "OMEGA_STUDIO_DEV_SEED=1 pnpm --filter @omega/studio dev:seed --store <dir>/.omega/studio/studio.sqlite [--days 5] [--runs 50] [--until <ISO instant>] [--entries a,b,c]";
/** Two models with a built-in price and one with none (its calls show as unpriced, reason no-price). */
export const STUDIO_DEV_SEED_MODELS = ["vertex:gemini-3.5-flash", "vertex-maas:zai-org/glm-5-maas", "seed:unpriced-local"] as const;
export const STUDIO_DEV_SEED_ENTRIES = ["triage", "refunds", "summarize"] as const;

export interface StudioDevSeedOptions {
  /** The dev store's SQLite file (`omega dev --store`, default `.omega/studio/studio.sqlite` in the project). */
  readonly store: string;
  readonly days?: number;
  readonly runs?: number;
  /** End of the window (exclusive); default: the current time. */
  readonly until?: Date;
  readonly entries?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface StudioDevSeedResult {
  readonly store: string;
  readonly since: string;
  readonly until: string;
  readonly runs: number;
  readonly failed: number;
  readonly feedback: number;
  readonly runIds: readonly string[];
}

export class StudioDevSeedRefused extends Error {
  override readonly name = "StudioDevSeedRefused";
}

const DAY = 86_400_000;

/** Why the seed must not run against these options, or undefined. */
export function studioDevSeedRefusal(options: StudioDevSeedOptions): string | undefined {
  const env = options.env ?? process.env;
  if (env[STUDIO_DEV_SEED_ENV] !== "1") {
    return `The Studio dev seed writes made-up runs and runs only with ${STUDIO_DEV_SEED_ENV}=1 set. Usage: ${STUDIO_DEV_SEED_USAGE}`;
  }
  if (env.OMEGA_STUDIO_RUN_STORE_URL !== undefined && env.OMEGA_STUDIO_RUN_STORE_URL !== "") {
    return "OMEGA_STUDIO_RUN_STORE_URL is set: the dev seed writes only a local dev store. Unset it and pass the dev store's SQLite file.";
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(options.store)) return "The dev seed does not write a run store URL: pass the local dev store's SQLite file.";
  if (options.store === "" || options.store === ":memory:") return "The dev seed needs the dev store's SQLite file (--store), not an in-memory store.";
  return undefined;
}

const positive = (value: number | undefined, fallback: number, name: string, max: number): number => {
  const given = value ?? fallback;
  if (!Number.isSafeInteger(given) || given < 1 || given > max) throw new StudioDevSeedRefused(`--${name} must be a whole number from 1 to ${String(max)}.`);
  return given;
};

const workflowOf = (id: string): AgentWorkflow => ({
  id, name: id, nodes: [{ id: "input", kind: "input" }, { id: "agent", kind: "agent" }, { id: "final", kind: "output" }],
  edges: [{ id: "input-agent", source: "input", target: "agent" }, { id: "agent-final", source: "agent", target: "final" }]
});

/** Writes `runs` runs spread over the `days` before `until`. Deterministic but for the ids. */
export async function seedStudioDevRuns(options: StudioDevSeedOptions): Promise<StudioDevSeedResult> {
  const refusal = studioDevSeedRefusal(options);
  if (refusal !== undefined) throw new StudioDevSeedRefused(refusal);
  const days = positive(options.days, 5, "days", 90);
  const count = positive(options.runs, 50, "runs", 5000);
  const entries = options.entries ?? STUDIO_DEV_SEED_ENTRIES;
  if (entries.length === 0 || entries.some((entry) => entry.trim() === "")) throw new StudioDevSeedRefused("--entries needs one or more entry ids.");
  const until = (options.until ?? new Date()).getTime();
  if (!Number.isFinite(until)) throw new StudioDevSeedRefused("--until must be an ISO instant.");
  const since = until - days * DAY;
  const location = path.resolve(options.store);
  const store = await StudioDevStore.open({ location, clock: () => new Date(until) });
  const prices = StudioPriceBook.forStore(location);
  const feedback = studioRunFeedback(store);
  const { index, events } = store.runStore;
  const runIds: string[] = [];
  let failed = 0, items = 0;
  try {
    for (let i = 0; i < count; i++) {
      // Evenly over the window, each nudged off the grid so buckets are uneven; the last run ends before `until`.
      const start = since + Math.floor(((i + 0.5) * (until - since)) / count) - ((i * 7919) % 600_000);
      const entry = entries[i % entries.length]!;
      const status: StudioRunStatus = i % 6 === 5 ? "failed" : i % 17 === 16 ? "cancelled" : "succeeded";
      if (status === "failed") failed++;
      const id = createId("workflow_run"), traceId = randomBytes(16).toString("hex");
      const owner: StudioRunOwner = { pid: process.pid, server: "studio-dev-seed", attempt: createId("attempt") };
      const at = (ms: number) => new Date(start + ms).toISOString();
      await index.start({
        id, workflowId: entry, traceId, executionId: createId("execution"), createdAt: at(0), startedAt: at(0),
        workflow: workflowOf(entry), input: { input: { seed: i } }, steps: [], checkpoints: []
      }, owner);
      store.threads.link({ runId: id, threadId: null, entryId: entry, createdAt: at(0) });
      const base = { workflowId: entry, workflowRunId: id, traceId };
      const append = (event: JsonObject) => events.append(id, owner.attempt, event);
      await append({ ...base, kind: "workflow.step.started", timestamp: at(50), nodeId: "agent", nodeKind: "agent" });
      // One call per run, a second on every fourth run with the next model: several models per run and per day.
      const calls = i % 4 === 0 ? [i % 3, (i + 1) % 3] : [i % 3];
      let elapsed = 100;
      for (const [turn, which] of calls.entries()) {
        const durationMs = 900 + ((i * 131 + turn * 977) % 4000);
        const input = 600 + ((i * 37) % 1400), output = 80 + ((i * 53) % 500);
        const call: StudioModelCall = {
          callId: createId("call"), model: STUDIO_DEV_SEED_MODELS[which]!, turn, startedAt: at(elapsed), durationMs,
          usage: { inputTokens: input, outputTokens: output, totalTokens: input + output }, costUsd: null, toolCalls: [], content: null
        };
        elapsed += durationMs;
        const event = { ...base, kind: STUDIO_MODEL_CALL_EVENT_KIND, timestamp: at(elapsed), nodeId: "agent", nodeKind: "agent", metadata: { modelCall: call } };
        // The price table in effect prices the call, as run-execution.ts does before it records an event.
        await append(pricedCallEvent(event as unknown as AgentWorkflowStreamEvent, prices) as unknown as JsonObject);
      }
      elapsed += 40;
      const failedStep = status === "failed";
      await append({
        ...base, kind: failedStep ? "workflow.step.failed" : "workflow.step.finished", timestamp: at(elapsed), nodeId: "agent", nodeKind: "agent",
        step: failedStep ? { status: "failed", error: "seeded failure (dev seed)" } : { status: "succeeded" }
      });
      await index.settle(id, owner, status, { steps: [], checkpoints: [], at: at(elapsed + 20) });
      // Feedback keys: a 1-5 quality score, a thumbs, and a 0-1 accuracy, each on part of the runs.
      const given = [
        ...(i % 3 === 0 ? [{ key: "quality", score: (i % 5) + 1 }] : []),
        ...(i % 4 === 1 ? [{ key: "helpful", score: i % 8 !== 1 }] : []),
        ...(i % 5 === 2 ? [{ key: "accuracy", score: (i % 10) / 10 }] : [])
      ];
      for (const request of given) {
        feedback.save({ ...newFeedback(parseStudioRunFeedbackRequest(request), id, "api", "studio-dev-seed"), createdAt: at(elapsed + 60_000) });
        items++;
      }
      runIds.push(id);
    }
  } finally {
    store.close();
  }
  return { store: location, since: new Date(since).toISOString(), until: new Date(until).toISOString(), runs: runIds.length, failed, feedback: items, runIds };
}

/** `--name value` / `--name=value` options of the package script. */
export function parseStudioDevSeedArgs(args: readonly string[], cwd: string, env: Readonly<Record<string, string | undefined>>): StudioDevSeedOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") continue;
    const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    if (!["--store", "--days", "--runs", "--until", "--entries"].includes(name)) throw new StudioDevSeedRefused(`Unknown option ${JSON.stringify(arg)}. Usage: ${STUDIO_DEV_SEED_USAGE}`);
    const value = equals > 0 ? arg.slice(equals + 1) : args[++i];
    if (value === undefined) throw new StudioDevSeedRefused(`${name} needs a value.`);
    values.set(name.slice(2), value);
  }
  const store = values.get("store");
  if (store === undefined) throw new StudioDevSeedRefused(`--store is required. Usage: ${STUDIO_DEV_SEED_USAGE}`);
  const number = (name: string) => values.has(name) ? Number(values.get(name)) : undefined;
  const until = values.get("until");
  const days = number("days"), runs = number("runs");
  return {
    store: /^[a-z][a-z0-9+.-]*:\/\//i.test(store) || store === ":memory:" ? store : path.resolve(cwd, store), env,
    ...(days === undefined ? {} : { days }), ...(runs === undefined ? {} : { runs }),
    ...(until === undefined ? {} : { until: new Date(until) }),
    ...(values.has("entries") ? { entries: values.get("entries")!.split(",").map((entry) => entry.trim()) } : {})
  };
}

/** The package script's body: 0 when seeded, 1 when refused (the reason on stderr). */
export async function studioDevSeedMain(
  args: readonly string[], cwd: string, env: Readonly<Record<string, string | undefined>>, print: (line: string) => void, error: (line: string) => void
): Promise<number> {
  try {
    // The refusal comes before anything else is read, so the switch is named whatever else is wrong.
    const refusal = studioDevSeedRefusal({ store: "-", env });
    if (refusal !== undefined) throw new StudioDevSeedRefused(refusal);
    const result = await seedStudioDevRuns(parseStudioDevSeedArgs(args, cwd, env));
    print(`Seeded ${String(result.runs)} runs (${String(result.failed)} failed, ${String(result.feedback)} feedback items) from ${result.since} to ${result.until} into ${result.store}.`);
    return 0;
  } catch (caught) {
    if (!(caught instanceof StudioDevSeedRefused)) throw caught;
    error(caught.message);
    return 1;
  }
}
