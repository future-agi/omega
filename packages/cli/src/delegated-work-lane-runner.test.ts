import { describe, expect, it } from "vitest";
import {
  runDelegatedWorkDispatchRunWorkerJobs,
  runDelegatedWorkWorkerPoolJobs,
  type DelegatedWorkDispatchRunWorkerJob,
  type DelegatedWorkWorkerPoolJob
} from "./delegated-work-lane-runner.js";

describe("delegated-work lane runner", () => {
  it("runs dispatch worker jobs with bounded concurrency and preserves result order", async () => {
    const jobs: DelegatedWorkDispatchRunWorkerJob[] = [
      {
        workerId: "agent:impl",
        deliveryCount: 2,
        runArgs: ["session-1", "--to", "agent:impl"],
        executor: "delegated_work_mailbox",
        workerAdapterRecordId: "adapter:impl"
      },
      {
        workerId: "agent:review",
        deliveryCount: 1,
        runArgs: ["session-1", "--to", "agent:review"],
        executor: "native_code_worker"
      }
    ];
    const active: string[] = [];
    let maxActive = 0;

    const result = await runDelegatedWorkDispatchRunWorkerJobs(jobs, {
      concurrency: 1,
      continueOnFailure: false,
      executeJob: async (job) => {
        active.push(job.workerId);
        maxActive = Math.max(maxActive, active.length);
        await Promise.resolve();
        active.pop();
        return job.workerId === "agent:impl" ? 0 : 1;
      }
    });

    expect(maxActive).toBe(1);
    expect(result.failure).toBe(true);
    expect(result.workerRuns).toEqual([
      {
        workerId: "agent:impl",
        deliveryCount: 2,
        executor: "delegated_work_mailbox",
        exitCode: 0,
        workerAdapterRecordId: "adapter:impl"
      },
      {
        workerId: "agent:review",
        deliveryCount: 1,
        executor: "native_code_worker",
        exitCode: 1
      }
    ]);
  });

  it("stops scheduling new worker-pool lanes after failure unless continue-on-failure is set", async () => {
    const jobs: DelegatedWorkWorkerPoolJob[] = [
      {
        workerId: "agent:first",
        attempt: 1,
        runArgs: ["session-1", "--to", "agent:first"],
        executor: "native_code_worker",
        workerRuntimeAdmissionSelection: "auto"
      },
      {
        workerId: "agent:second",
        attempt: 1,
        runArgs: ["session-1", "--to", "agent:second"],
        executor: "delegated_work_mailbox",
        adapterRecordId: "adapter:second"
      }
    ];
    const executed: string[] = [];

    const result = await runDelegatedWorkWorkerPoolJobs(jobs, {
      concurrency: 1,
      continueOnFailure: false,
      executeJob: async (job) => {
        executed.push(job.workerId);
        return 1;
      }
    });

    expect(executed).toEqual(["agent:first"]);
    expect(result.failure).toBe(true);
    expect(result.workerRuns).toEqual([
      {
        workerId: "agent:first",
        attempt: 1,
        executor: "native_code_worker",
        exitCode: 1,
        workerRuntimeAdmissionSelection: "auto"
      }
    ]);
  });
});
