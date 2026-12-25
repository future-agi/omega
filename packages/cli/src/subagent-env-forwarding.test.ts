import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStoreFileSync } from "../../../scripts/lib/store-text.mjs";
import { delegatedWorkDispatchRunMailboxArgs } from "./delegated-work-dispatch-helpers.js";
import {
  delegatedWorkWorkerPoolMailboxArgs,
  type DelegatedWorkWorkerPoolHelpersDeps
} from "./delegated-work-worker-pool-helpers.js";
import {
  createDelegatedWorkDispatchNativeCodeWorkerMailboxArgs,
  createDelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs
} from "./delegated-work-native-code-worker.js";
import { subagentCommand } from "./subagent-command.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-subagent-env-fwd-"));
  vi.stubEnv("OMEGA_TEST_FWD_PLAIN", "forwarded-value");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const valuesAfter = (args: string[], flag: string): string[] =>
  args.flatMap((arg, index) => (arg === flag && args[index + 1] !== undefined ? [args[index + 1]!] : []));

const poolDeps = {
  valueAfter: (args: string[], flag: string) => valuesAfter(args, flag)[0],
  valuesAfter,
  hasFlag: (args: string[], flag: string) => args.includes(flag),
  optionalInt: () => undefined,
  delegatedWorkWorkerPoolAdapterStorePath: () => undefined,
  appendDelegatedWorkMailboxRunInteractiveFlags: () => undefined
} as unknown as DelegatedWorkWorkerPoolHelpersDeps;

describe("subagent environment flags reach the worker", () => {
  it("omega subagent run --pass-env NAME gives the worker that one variable", async () => {
    const store = path.join(dir, "sessions.json");
    const code = await subagentCommand([
      "run",
      "--command", process.execPath,
      "--arg", "-e",
      "--arg", "process.stdout.write('plain=' + (process.env.OMEGA_TEST_FWD_PLAIN ?? 'unset'))",
      "--pass-env", "OMEGA_TEST_FWD_PLAIN",
      "--task", "print the variable",
      "--cwd", dir,
      "--store", store,
      "--json"
    ]);
    expect(code).toBe(0);
    // The session store is encrypted at rest with the setup's OMEGA_STORE_KEY: read it through the store reader.
    expect(readStoreFileSync(store)).toContain("plain=forwarded-value");
  });

  it("dispatch-run forwards --pass-env and --inherit-env to each mailbox-run lane", () => {
    const runArgs = delegatedWorkDispatchRunMailboxArgs(
      ["plan.json", "--command", "agent-cli", "--pass-env", "A_KEY", "--pass-env", "B_KEY", "--inherit-env"],
      {
        planId: "plan",
        sessionId: "session",
        workerId: "agent:worker",
        deliveryCount: 1,
        mailboxStorePath: "m.json",
        delegatedWorkStorePath: "d.json",
        subagentSessionStorePath: "s.json"
      }
    );
    expect(valuesAfter(runArgs, "--pass-env")).toEqual(["A_KEY", "B_KEY"]);
    expect(runArgs).toContain("--inherit-env");
  });

  it("worker-pool forwards --pass-env and --inherit-env to each mailbox-run lane", () => {
    const runArgs = delegatedWorkWorkerPoolMailboxArgs(
      ["session", "--command", "agent-cli", "--pass-env", "A_KEY", "--pass-env", "B_KEY", "--inherit-env"],
      undefined,
      { workerId: "agent:worker" },
      "session",
      undefined,
      poolDeps
    );
    expect(valuesAfter(runArgs, "--pass-env")).toEqual(["A_KEY", "B_KEY"]);
    expect(runArgs).toContain("--inherit-env");
  });

  it("an id a lane is started for is text", () => {
    const stores = { mailboxStorePath: "m.json", delegatedWorkStorePath: "d.json", subagentSessionStorePath: "s.json" };
    const lane = { planId: "plan", sessionId: "session", workerId: "agent:worker", deliveryCount: 1, ...stores };
    const pool = (worker: { workerId: string; adapterId?: string; claimer?: string }) =>
      delegatedWorkWorkerPoolMailboxArgs(["session", "--command", "agent-cli"], undefined, worker, "session", undefined, poolDeps);
    const option = "--inherit-env";
    for (const build of [
      () => delegatedWorkDispatchRunMailboxArgs(["plan.json"], { ...lane, workerId: option }),
      () => delegatedWorkDispatchRunMailboxArgs(["plan.json"], { ...lane, workerAdapterRecordId: option }),
      () => delegatedWorkDispatchRunMailboxArgs(["plan.json"], { ...lane, planId: option }),
      () => createDelegatedWorkDispatchNativeCodeWorkerMailboxArgs(["plan.json"], { ...lane, workerId: option }),
      () => createDelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs(["session"], { ...lane, workerId: option }),
      () => createDelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs(["session"], { ...lane, claimer: option }),
      () => pool({ workerId: option }),
      () => pool({ workerId: "agent:worker", adapterId: option }),
      () => pool({ workerId: "agent:worker", claimer: option })
    ]) {
      expect(build).toThrow('The id "--inherit-env" begins with "--", as an option does, so no worker was started for it.');
    }
    expect(pool({ workerId: "-worker" })).toContain("-worker");
  });
});
