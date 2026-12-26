import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSandboxConformance, SandboxError } from "@omega/core";
import { decodeEnvelopes, encodeEnvelope, foldStart } from "./e2b-connect.js";
import { createE2BBackend, createE2BSandboxProvider } from "./e2b.js";
import type { HostedSandboxError } from "./errors.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";

let fake: FakeE2B;
beforeAll(async () => {
  fake = await startFakeE2B();
});
afterAll(async () => {
  await fake.close();
});

const make = (extra: Record<string, unknown> = {}) =>
  createE2BSandboxProvider({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}`, ...extra });

describe("connect envelopes", () => {
  it("round-trips a message and folds a Start stream, treating a missing exitCode as 0", () => {
    const wire = new Uint8Array([
      ...encodeEnvelope({ event: { data: { stdout: Buffer.from("hi").toString("base64") } } }),
      ...encodeEnvelope({ event: { end: { exited: true } } })
    ]);
    const folded = foldStart(decodeEnvelopes(wire));
    expect(folded).toMatchObject({ exitCode: 0, stdout: "hi", stderr: "" });
    expect(() => decodeEnvelopes(wire.subarray(0, wire.length - 2))).toThrow(/truncated/);
  });

  it("reads a non-zero exit code and an end-of-stream error", () => {
    const wire = new Uint8Array([...encodeEnvelope({ event: { end: { exitCode: 3 } } })]);
    expect(foldStart(decodeEnvelopes(wire)).exitCode).toBe(3);
    const failed = new Uint8Array(5 + 2);
    failed[0] = 2;
    failed.set(new TextEncoder().encode("{}"), 5);
    new DataView(failed.buffer).setUint32(1, 2, false);
    expect(foldStart(decodeEnvelopes(failed)).exitCode).toBe(0);
  });
});

describe("e2b provider against the fake server", () => {
  it("passes every core conformance case with one sandbox, then deletes it", async () => {
    const provider = make();
    try {
      const report = await runSandboxConformance(provider, { label: "e2b-fake", timeoutKillMs: 2_000 });
      const failures = report.cases.filter((c) => !c.ok);
      expect(failures, JSON.stringify(failures)).toEqual([]);
      expect(report.passed).toBe(10);
      expect(fake.sandboxes.size).toBe(1);
    } finally {
      await provider.close();
    }
    expect(fake.sandboxes.size).toBe(0);
  });

  it("names E2B_API_KEY when no key is set", () => {
    const saved = process.env.E2B_API_KEY;
    delete process.env.E2B_API_KEY;
    try {
      expect(() => createE2BBackend()).toThrow(/E2B_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.E2B_API_KEY = saved;
    }
  });

  it("sends the key header, a lifetime timeout in seconds, metadata, env and network policy on create", async () => {
    fake.requests.length = 0;
    const provider = make({ template: "tpl", env: { A: "1" }, metadata: { m: "x" }, allowInternetAccess: false, timeoutSec: 90 });
    try {
      await provider.sandboxId();
      const create = fake.requests.find((r) => r.path === "/v2/sandboxes")!;
      expect(create.apiKey).toBe(fake.apiKey);
      expect(JSON.parse(create.body)).toMatchObject({
        templateID: "tpl",
        timeout: 90,
        envVars: { A: "1" },
        metadata: { m: "x", "omega.owner": "omega-sandbox-hosted" },
        allow_internet_access: false
      });
      expect(provider.supportsNetworkNone).toBe(true);
    } finally {
      await provider.close();
    }
  });

  it("calls envd with the access token and the Connect content type, secrets only in envs", async () => {
    fake.requests.length = 0;
    const provider = make();
    try {
      const ws = await provider.createWorkspace();
      const r = await provider.exec(ws, { command: "sh", args: ["-c", 'printf %s "$K"'], env: { K: "very-secret" } });
      expect(r.stdout).toBe("very-secret");
      const start = fake.requests.filter((x) => x.path.endsWith("/process.Process/Start")).at(-1)!;
      expect(start.accessToken).toBe("envd-token-fake");
      expect(start.contentType).toBe("application/connect+json");
      const asText = start.body;
      expect(asText).toContain("very-secret"); // in process.envs ...
      expect(asText).not.toMatch(/very-secret.*very-secret/s);
      expect(JSON.stringify(r.evidence)).not.toContain("very-secret");
      expect(JSON.stringify(r)).not.toContain(fake.apiKey);
    } finally {
      await provider.close();
    }
  });

  it("uploads files as the user that commands run as, not as the template's default user", async () => {
    const calls: { url: URL; headers: Headers }[] = [];
    const provider = make({
      template: "tpl",
      fetch: (input: string | URL, init?: RequestInit) => {
        calls.push({ url: new URL(input), headers: new Headers(init?.headers) });
        return fetch(input, init);
      }
    });
    try {
      const ws = await provider.createWorkspace({ files: { "run.sh": "echo hi" } });
      expect((await provider.exec(ws, { command: "sh", args: ["run.sh"] })).stdout).toBe("hi\n");
      const upload = calls.find((call) => call.url.pathname.endsWith("/files"))!;
      const command = calls.find((call) => call.url.pathname.endsWith("/process.Process/Start"))!;
      expect(command.headers.get("authorization")).toBe(`Basic ${Buffer.from("user:").toString("base64")}`);
      expect(upload.url.searchParams.get("path")).toBe(`${ws.rootDir}/run.sh`);
      expect(upload.url.searchParams.get("username")).toBe("user");
    } finally {
      await provider.close();
    }
  });

  it.each([
    [401, "unauthorized", /E2B_API_KEY/],
    [429, "rate_limited", /rate limiting/],
    [500, "unavailable", /unavailable/]
  ])("maps create status %i to %s", async (status, reason, text) => {
    fake.inject({ pattern: /^POST \/v2\/sandboxes$/, status, body: JSON.stringify({ message: "nope" }) });
    const provider = make();
    const error = (await provider.sandboxId().catch((e: unknown) => e)) as HostedSandboxError;
    expect(error).toBeInstanceOf(SandboxError);
    expect(error.reason).toBe(reason);
    expect(error.message).toMatch(text);
    expect(error.message).not.toContain(fake.apiKey);
    await provider.close();
  });

  it("maps a gateway timeout on Start to a timed-out result, and delete tolerates 404", async () => {
    const provider = make();
    const ws = await provider.createWorkspace();
    fake.inject({ pattern: /process\.Process\/Start$/, status: 504, body: "{}" });
    const result = await provider.exec(ws, { command: "sleep", args: ["1"], timeoutMs: 1_000 });
    expect(result.timedOut).toBe(true);
    fake.sandboxes.clear(); // deleted behind our back
    await provider.close();
  });
});
