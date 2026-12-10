/**
 * W1-OSS-DEPLOY-IDENTITY: exactly which spans reach Future AGI when a process that traces there gets
 * SIGTERM in the middle of a run. The rollback dialog's in-flight line quotes this receipt.
 *
 * A real `runAgent` in a child process (`futureagi-tracing-sigterm.child.ts`) traces to a recording
 * Future AGI stand-in on 127.0.0.1 with the sink's production defaults (an idle trace's ended spans go
 * out 5 to 10 s after its last event). It finishes one run, then holds a second run in a tool that never returns, and the
 * test sends SIGTERM. What the recorder holds afterwards is compared span by span.
 *
 * Set OMEGA_DEPLOY_IDENTITY_RECEIPT=<file> to write what was measured as JSON.
 */

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface Arrived {
  readonly run: string;
  readonly name: string;
  readonly status: number;
  readonly partial: boolean;
  readonly revision: number | undefined;
}

interface Measured {
  readonly mode: "default" | "exit" | "flush";
  readonly sigtermAfterMs: number;
  readonly exit: string;
  readonly first: string[];
  readonly inFlight: string[];
  readonly posts: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));
let server: Server;
let baseUrl = "";
const received: string[] = [];
const measured: Measured[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => {
      received.push(body);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const file = process.env.OMEGA_DEPLOY_IDENTITY_RECEIPT;
  if (file !== undefined && file !== "" && measured.length > 0) {
    writeFileSync(file, `${JSON.stringify({ test: "futureagi-tracing-sigterm", node: process.version, measured }, null, 2)}\n`);
  }
});

function spansIn(bodies: readonly string[]): Arrived[] {
  return bodies.flatMap((body) => {
    const parsed = JSON.parse(body) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string; status: { code: number }; attributes: Array<{ key: string; value: Record<string, unknown> }> }> }> }>;
    };
    return parsed.resourceSpans.flatMap((entry) => entry.scopeSpans.flatMap((scope) => scope.spans.map((span) => {
      const value = (key: string) => span.attributes.find((item) => item.key === key)?.value;
      return {
        run: String(value("omega.run.id")?.stringValue ?? ""),
        name: span.name,
        status: span.status.code,
        partial: value("omega.trace.partial")?.boolValue === true,
        revision: value("omega.deployment.revision")?.intValue === undefined ? undefined : Number(value("omega.deployment.revision")!.intValue)
      };
    })));
  });
}

/** Runs the child, sends SIGTERM `afterMs` after the held tool starts, and returns what arrived. */
async function sigtermMidRun(mode: Measured["mode"], afterMs: number): Promise<{ spans: Arrived[]; exit: string }> {
  received.length = 0;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FI_API_KEY: "test-fi-api-key", FI_SECRET_KEY: "test-fi-secret-key", FI_BASE_URL: baseUrl,
    OMEGA_DEPLOY_NAME: "support-agent", OMEGA_DEPLOY_REVISION: "1", SIGTERM_MODE: mode
  };
  delete env.FI_TRACES_URL;
  const child = spawn(process.execPath, ["--import", "tsx", path.join(here, "futureagi-tracing-sigterm.child.ts")], { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<string>((resolve) => child.on("exit", (code, signal) => resolve(signal ?? `code ${code}`)));
  await new Promise<void>((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("IN_TOOL")) resolve();
    });
    child.on("exit", () => reject(new Error(`the child exited before its tool started: ${out}`)));
  });
  // The finished run's POST went out when it ended; wait for it to land so a slow runner cannot turn
  // "arrived" into a race with the signal.
  const deadline = Date.now() + 10_000;
  while (received.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, afterMs));
  child.kill("SIGTERM");
  const exit = await exited;
  // A POST the child finished is already recorded; give the server a moment to read the last body.
  await new Promise((resolve) => setTimeout(resolve, 200));
  return { spans: spansIn(received), exit };
}

function record(mode: Measured["mode"], afterMs: number, result: { spans: Arrived[]; exit: string }, firstRun: string): void {
  const label = (span: Arrived) => `${span.name}${span.partial ? " (partial)" : ""}${span.status === 0 ? " (open)" : ""}`;
  measured.push({
    mode, sigtermAfterMs: afterMs, exit: result.exit, posts: received.length,
    first: result.spans.filter((span) => span.run === firstRun).map(label).sort(),
    inFlight: result.spans.filter((span) => span.run !== firstRun).map(label).sort()
  });
}

const FIRST_RUN = ["agent.contract.evaluated", "chat acme:desk-1", "chat acme:desk-1", "execute_tool lookup_order", "invoke_agent desk", "run.checkpointed"];

describe("SIGTERM in the middle of a run", () => {
  it("default action, 300 ms into the tool: the finished run arrived whole; nothing of the run in flight", async () => {
    const result = await sigtermMidRun("default", 300);
    const firstRun = result.spans.find((span) => span.name === "invoke_agent desk")?.run ?? "";
    record("default", 300, result, firstRun);
    expect(result.exit).toBe("SIGTERM");
    expect(result.spans.filter((span) => span.run === firstRun).map((span) => span.name).sort()).toEqual(FIRST_RUN);
    expect(result.spans.filter((span) => span.run !== firstRun)).toEqual([]);
    expect(result.spans.every((span) => span.revision === 1)).toBe(true);
  }, 60_000);

  it("process.exit(0) on SIGTERM, 300 ms into the tool: the same, nothing of the run in flight", async () => {
    const result = await sigtermMidRun("exit", 300);
    const firstRun = result.spans.find((span) => span.name === "invoke_agent desk")?.run ?? "";
    record("exit", 300, result, firstRun);
    expect(result.exit).toBe("code 0");
    expect(result.spans.filter((span) => span.run === firstRun).map((span) => span.name).sort()).toEqual(FIRST_RUN);
    expect(result.spans.filter((span) => span.run !== firstRun)).toEqual([]);
  }, 60_000);

  // The idle sweep runs every flushIntervalMs (5 s) and sends a trace idle for 5 s, so the ended spans
  // leave between 5 and 10 s after the run's last event; 11 s is past both.
  it("default action, 11 s into the tool: the idle flush had sent the run's ended spans; its agent and tool spans never arrive", async () => {
    const result = await sigtermMidRun("default", 11_000);
    const firstRun = result.spans.find((span) => span.name === "invoke_agent desk")?.run ?? "";
    record("default", 11_000, result, firstRun);
    expect(result.spans.filter((span) => span.run === firstRun).map((span) => span.name).sort()).toEqual(FIRST_RUN);
    expect(result.spans.filter((span) => span.run !== firstRun).map((span) => span.name).sort()).toEqual(["agent.contract.evaluated", "chat acme:desk-1", "run.checkpointed"]);
  }, 60_000);

  it("a host that awaits closeFutureAgiTracing() on SIGTERM: the run in flight arrives as it stood, its agent span partial and its tool span open", async () => {
    const result = await sigtermMidRun("flush", 300);
    const firstRun = result.spans.find((span) => span.name === "invoke_agent desk" && !span.partial)?.run ?? "";
    record("flush", 300, result, firstRun);
    expect(result.exit).toBe("code 0");
    expect(result.spans.filter((span) => span.run === firstRun).map((span) => span.name).sort()).toEqual(FIRST_RUN);
    const inFlight = result.spans.filter((span) => span.run !== firstRun);
    expect(inFlight.map((span) => span.name).sort()).toEqual(["agent.contract.evaluated", "chat acme:desk-1", "execute_tool hold", "invoke_agent desk", "run.checkpointed"]);
    const root = inFlight.find((span) => span.name === "invoke_agent desk")!;
    expect([root.partial, root.status]).toEqual([true, 0]);
    expect(inFlight.find((span) => span.name === "execute_tool hold")!.status).toBe(0);
    expect(inFlight.every((span) => span.revision === 1)).toBe(true);
  }, 60_000);
});
