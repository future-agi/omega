import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFutureAgiTraceSinkFromEnv } from "./futureagi-tracing.js";
import { traceEvent } from "./index.js";

// A self-hoster who sets their own install's keys but not FI_BASE_URL sends traces to Future AGI cloud, which refuses
// them; that was only counted in stats(). The first refusal from the cloud traces URL now prints one notice on standard
// error. Every POST here goes to an injected fetch: nothing leaves the machine.

const API_KEY = "fi_api_selfhost_0123456789abcdef";
const SECRET_KEY = "fi_secret_selfhost_fedcba9876543210";
const PROMPT = "summarise the quarterly numbers for acme";

const written: string[] = [];
afterEach(() => vi.restoreAllMocks());

function captureStandardError(): void {
  const real = fs.writeSync.bind(fs) as (...args: unknown[]) => number;
  vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
    if (fd === 2 && typeof rest[0] === "string") {
      written.push(rest[0]);
      return rest[0].length;
    }
    return real(fd, ...rest);
  }) as typeof fs.writeSync);
}

async function sendOneTrace(
  env: Record<string, string>,
  answer: () => unknown,
  id: string,
  fetchImpl?: typeof globalThis.fetch
): Promise<{ readonly posted: string[]; readonly exported: number }> {
  const posted: string[] = [];
  const sink = createFutureAgiTraceSinkFromEnv(
    { FI_API_KEY: API_KEY, FI_SECRET_KEY: SECRET_KEY, ...env },
    {
      flushOnExit: false,
      sleep: async () => {},
      fetch:
        fetchImpl ??
        (async (input) => {
          posted.push(String(input));
          return answer() as Response;
        })
    }
  )!;
  sink.record(traceEvent(`trace_${id}`, `run_${id}`, "run.started", { agentId: "a", input: PROMPT }));
  sink.record(traceEvent(`trace_${id}`, `run_${id}`, "run.finished", { output: "the numbers" }));
  await sink.flush();
  const exported = sink.stats().exported;
  sink.close();
  return { posted, exported };
}

const status = (code: number) => () => new Response("{}", { status: code });
const notices = (): string[] => written.filter((chunk) => chunk.includes("FI_BASE_URL"));

describe("a refusal from Future AGI cloud is noticed once", () => {
  it("prints one notice for the first cloud refusal, however the cloud URL is spelled, and none otherwise", async () => {
    captureStandardError();

    // Not the cloud, not a refusal, or not a status at all: no notice.
    expect((await sendOneTrace({ FI_BASE_URL: "http://localhost:4318" }, status(401), "own")).posted).toEqual(["http://localhost:4318/tracer/v1/traces"]);
    for (const [code, id] of [[200, "ok"], [429, "busy"], [503, "down"], [408, "slow"]] as const) {
      expect((await sendOneTrace({}, status(code), id)).posted[0], String(code)).toBe("https://api.futureagi.com/tracer/v1/traces");
    }
    await sendOneTrace({}, () => ({ ok: false }), "odd");
    await sendOneTrace({}, () => ({ ok: false, status: "401" }), "text-status");
    // The caller's fetch keeps its receiver: one that needs `this` still delivers.
    const delivered = await sendOneTrace({}, status(200), "receiver", async function (this: unknown) {
      if (this === undefined) throw new Error("called without a receiver");
      return new Response("{}", { status: 200 });
    });
    expect(delivered.exported).toBeGreaterThan(0);
    expect(notices()).toEqual([]);

    // The first refusal from the cloud URL, spelled with an upper-case host, the default port and a trailing slash.
    const refused = await sendOneTrace({ FI_BASE_URL: "https://API.FUTUREAGI.COM:443/" }, status(401), "refused");
    expect(refused.posted).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    const [notice] = notices();
    expect(notice).toContain("401");
    for (const value of [API_KEY, SECRET_KEY, PROMPT]) expect(notice).not.toContain(value);

    // Later refusals, from the same configuration or another sink, print nothing more.
    await sendOneTrace({}, status(403), "again");
    await sendOneTrace({ FI_PROJECT_NAME: "other" }, status(401), "other");
    expect(notices()).toHaveLength(1);
  });
});
