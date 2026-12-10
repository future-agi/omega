// A supervisor or runner spawn's stdout preview is masked before Studio stores it: the command path and its
// directory, the working directory (as given and resolved) and each argument of 3 or more characters become
// [masked], then the trace export's secret masking runs (secret shapes and known secret values). The cut to 500
// characters comes after masking. Env and stdin are not part of the Studio payload.
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TraceEvent } from "@omega/core";
import { STUDIO_SUBAGENT_OUTPUT_CHARS } from "@omega/studio-protocol";
import { studioSubagentEventOf } from "./subagent-tap.js";

const at = "2026-01-01T00:00:00.000Z";
const traceEvent = (kind: string, data: unknown): TraceEvent => ({ id: "e", traceId: "t", runId: "r", kind, timestamp: at, data } as unknown as TraceEvent);
const savedKey = process.env.OPENAI_API_KEY;
afterEach(() => { if (savedKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedKey; });

const ARG = "PLANTED-ARG-7f3a";
const CWD = "PLANTED-REL-7f3a";
const COMMAND = "/opt/planted-7f3a/bin/agent-cli";
const SECRET = "sk-test-PLANTED-7f3a0123456789abcdefABCDEF0123";
const ENV_SECRET = "PLANTED-env-secret-value-7f3a-0123456789";

function finished(stdout: string, extra: Record<string, unknown> = {}) {
  return studioSubagentEventOf(traceEvent("subagent.finished", {
    id: "run_m", status: "succeeded", command: COMMAND, args: ["-c", ARG], cwd: CWD, durationMs: 5, exitCode: 0,
    evidence: { stdoutPreview: stdout }, env: { OPENAI_API_KEY: ENV_SECRET }, stdin: "stdin-PLANTED-7f3a", ...extra
  }));
}

describe("the Studio payload of a supervisor spawn's output", () => {
  it("masks a planted argument, the cwd as given and resolved, the command path and its directory, and a secret-shaped value", () => {
    const resolved = path.resolve(process.cwd(), CWD);
    const event = finished(`arg=${ARG} cwd=${CWD} abs=${resolved} cmd=${COMMAND} dir=/opt/planted-7f3a/bin key=${SECRET} done`);
    const payload = JSON.stringify(event);
    for (const planted of [ARG, CWD, resolved, COMMAND, "/opt/planted-7f3a/bin", SECRET]) expect(payload).not.toContain(planted);
    expect(event!.outputPreview).toContain("[masked]");
    expect(event!.outputPreview).toContain("done");
  });

  it("masks a known secret value from the process environment", () => {
    process.env.OPENAI_API_KEY = ENV_SECRET;
    const payload = JSON.stringify(finished(`token ${ENV_SECRET} end`));
    expect(payload).not.toContain(ENV_SECRET);
    expect(payload).toContain("end");
  });

  it("redacts a secret that holds an argument's value in its middle before it masks arguments, leaving no fragment", () => {
    const secret = `ENVSECRET-head-${ARG}-tail-0123456789`;
    process.env.OPENAI_API_KEY = secret;
    const payload = JSON.stringify(finished(`token ${secret} end`));
    for (const fragment of ["ENVSECRET", "head", "tail-0123456789", "0123456789", secret]) expect(payload).not.toContain(fragment);
    expect(payload).toContain("end");
  });

  it("keeps short arguments and ordinary words, and does not carry env or stdin", () => {
    const event = finished("-c ok hello");
    expect(event!.outputPreview).toBe("-c ok hello");
    const payload = JSON.stringify(event);
    expect(payload).not.toContain("stdin-PLANTED-7f3a");
    expect(payload).not.toContain(ENV_SECRET);
  });

  it("cuts after masking, so a value across the cut leaves no prefix", () => {
    const event = finished(`${"a".repeat(STUDIO_SUBAGENT_OUTPUT_CHARS - 5)}${ARG}tail`);
    expect(event!.outputPreview!.length).toBeLessThanOrEqual(STUDIO_SUBAGENT_OUTPUT_CHARS);
    expect(event!.outputPreview).not.toContain("PLANT");
  });
});
