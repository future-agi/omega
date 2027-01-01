/**
 * The record of a finished `omega society run`, kept in Omega's home as a durable run, so `omega runs list` and
 * `omega runs get <id> --json` show who did what after the report on stdout is gone.
 *
 * It is a SQLite file of its own: a report can hold the answers of a thousand members, and a JSON store is read and
 * written whole for each run. A run that cannot be kept is still a finished run: the caller says so and goes on.
 */
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import type { DurableRunStatus, JsonObject } from "@omega/core";
import { ownField } from "../own-fields.js";
import { withDurableRunStore } from "../run-stores.js";
import { omegaHomeDirectory } from "../telemetry/config.js";
import { withoutSecrets } from "./member-work.js";

export const SOCIETY_RUN_STORE_FILE = "society-runs.sqlite";
/** The agent that `omega runs list` shows for these runs. */
export const SOCIETY_RUN_AGENT_ID = "omega-society-run";

/** Where a kept run is: `omega runs get <id> --run-store <store>`. */
export interface SocietyRunRecordPlace {
  readonly id: string;
  readonly store: string;
}

export interface SocietyRunToKeep {
  readonly goal: string;
  readonly model: string;
  readonly result: string;
  readonly status: Extract<DurableRunStatus, "succeeded" | "failed" | "cancelled">;
  readonly startedAt: number;
  /** Why it did not deliver. */
  readonly error?: string;
  /** The rest of the report. */
  readonly report: object;
}

/** The store in Omega's home; undefined where the environment of the run names no home. */
export function societyRunStorePath(env: NodeJS.ProcessEnv): string | undefined {
  const isNamed = ["OMEGA_HOME", "HOME", "USERPROFILE"].some((name) => {
    const value = ownField(env, name);
    return typeof value === "string" && value.trim() !== "";
  });
  return isNamed ? path.join(omegaHomeDirectory(env), SOCIETY_RUN_STORE_FILE) : undefined;
}

/** The value with every text in it masked, as plain JSON. */
function masked(value: unknown): unknown {
  if (typeof value === "string") return withoutSecrets(value);
  if (Array.isArray(value)) return value.map(masked);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, masked(field)]));
}

export async function keepSocietyRun(
  store: string,
  run: SocietyRunToKeep,
): Promise<SocietyRunRecordPlace> {
  await mkdir(path.dirname(store), { recursive: true, mode: 0o700 });
  // Made here first, so that nobody else can read it: SQLite gives its side files the rights of this one.
  await (await open(store, "a", 0o600)).close();
  const goal = withoutSecrets(run.goal);
  const metadata = masked(JSON.parse(JSON.stringify({ societyRun: run.report }))) as JsonObject;
  return await withDurableRunStore(store, async (runs) => {
    const { id, sessionId, traceId } = await runs.create({
      agent: {
        id: SOCIETY_RUN_AGENT_ID,
        name: "omega society run",
        instructions: "",
        model: run.model,
        tools: [],
      },
      input: { input: goal },
      status: run.status,
      metadata,
    });
    await runs.update(id, {
      startedAt: new Date(run.startedAt).toISOString(),
      endedAt: new Date().toISOString(),
      output: {
        id,
        agentId: SOCIETY_RUN_AGENT_ID,
        sessionId,
        traceId,
        content: withoutSecrets(run.result),
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
      },
      ...(run.error === undefined ? {} : { error: withoutSecrets(run.error) }),
    });
    return { id, store };
  });
}
