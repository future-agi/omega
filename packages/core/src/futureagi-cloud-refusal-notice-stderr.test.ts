import fs from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { closeFutureAgiTracing, resolveFutureAgiTraceSink } from "./futureagi-tracing.js";
import { traceEvent } from "./index.js";

// The cloud-refusal notice on the path the runtime uses (the process-wide sink, the global fetch), with a standard
// error that fails: the run still completes. The global fetch is replaced: nothing leaves the machine.

afterAll(async () => {
  await closeFutureAgiTracing();
  vi.restoreAllMocks();
});

describe("the cloud-refusal notice never fails a run", () => {
  it("a broken standard error is swallowed, and the notice is attempted once", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 401 }));
    const real = fs.writeSync.bind(fs) as (...args: unknown[]) => number;
    let attempts = 0;
    vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
      if (fd === 2 && typeof rest[0] === "string" && rest[0].includes("FI_BASE_URL")) {
        attempts += 1;
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      }
      return real(fd, ...rest);
    }) as typeof fs.writeSync);

    const sink = resolveFutureAgiTraceSink({ FI_API_KEY: "fi_api_selfhost_0001", FI_SECRET_KEY: "fi_secret_selfhost_0002" })!;
    for (const id of ["one", "two"]) {
      sink.record(traceEvent(`trace_${id}`, `run_${id}`, "run.started", { agentId: "a" }));
      sink.record(traceEvent(`trace_${id}`, `run_${id}`, "run.finished", { output: "done" }));
      await expect(sink.flush()).resolves.toBeUndefined();
    }
    // One POST per trace: the refusal is not retried, and the failing notice does not turn it into a retried error.
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(attempts).toBe(1);
  });
});
