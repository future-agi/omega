import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cliMain from "./cli-main.js";
import { createRemoteAgentRelease, completeRemoteRun, failRemoteRun } from "./omega-server-client.js";

// Records the CLI sends to an Omega server (a run's failure or output, a
// release) are kept where other workspace members read them, so a key saved in the connect store, or a credential-named
// environment value, is replaced in every string leaf before the record is sent. The bin registers the connect store
// as a source of known values; registering reads nothing.

const KEY = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b";
const VARIABLES = ["HOME", "OMEGA_HOME", "OMEGA_PROFILE", "USERPROFILE"] as const;
const api = core as unknown as {
  readonly registerKnownSecretValuesSource?: (source: () => readonly string[]) => () => void;
  readonly resetKnownSecretValuesSourcesForTests?: () => void;
  readonly knownSecretValuesNow?: () => string[];
};
const runMain = (cliMain as unknown as { readonly runMain: (args: readonly string[]) => Promise<void> }).runMain;

let saved: Record<string, string | undefined> = {};
let home = "";
let sent: string[] = [];
beforeEach(async () => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "omega-server-record-"));
  await writeFile(path.join(home, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: KEY } } }), { mode: 0o600 });
  process.env.OMEGA_HOME = home;
  sent = [];
  vi.stubGlobal("fetch", (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ run: { id: "run-1" }, release: { id: "rel-1" } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  api.resetKnownSecretValuesSourcesForTests?.();
  for (const name of VARIABLES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});

describe("records sent to an Omega server carry no key the process holds", () => {
  it("masks a stored key in a run failure, a run output and a release; ids and shape stay", async () => {
    const { storedSecretValuesNow } = await import("./connect/stored-secret-values.js");
    api.registerKnownSecretValuesSource?.(() => storedSecretValuesNow());
    const auth = { headers: {} };
    await failRemoteRun("https://omega.example.invalid", auth as never, "run-1", `provider said 401 for ${KEY}`, { failedByWorkerId: "w1" });
    await completeRemoteRun("https://omega.example.invalid", auth as never, "run-1", { content: `the key was ${KEY}` } as never, { worker: "w1" });
    await createRemoteAgentRelease("https://omega.example.invalid", auth as never, { name: "r", notes: `rotated ${KEY}` });
    expect(sent).toHaveLength(3);
    for (const body of sent) {
      expect(body).not.toContain(KEY);
      expect(() => JSON.parse(body)).not.toThrow();
    }
    expect(JSON.parse(sent[0]!)).toMatchObject({ error: "provider said 401 for [redacted]", metadata: { failedByWorkerId: "w1" } });
  });

  it("the bin registers the connect store as a source of known values, again after a reset (echo-store-read-scope.test.ts shows registering reads nothing)", async () => {
    const quietly = async (): Promise<void> => {
      const out = process.stdout.write;
      process.stdout.write = (() => true) as typeof process.stdout.write;
      try {
        await runMain(["--version"]).catch(() => undefined);
      } finally {
        process.stdout.write = out;
      }
    };
    for (let round = 0; round < 2; round += 1) {
      api.resetKnownSecretValuesSourcesForTests?.();
      expect(api.knownSecretValuesNow?.() ?? []).not.toContain(KEY);
      await quietly();
      expect(api.knownSecretValuesNow?.() ?? [], `round ${round}`).toContain(KEY);
    }
  });

  it("masking never renames a record's fields: an env credential value equal to a field name leaves the field (the r1 review's SEC-03)", async () => {
    vi.stubEnv("OMEGA_TEST_RECORD_TOKEN", "metadata");
    try {
      await failRemoteRun("https://omega.example.invalid", { headers: {} } as never, "run-1", "worker said metadata", { failedByWorkerId: "w1" });
    } finally {
      vi.unstubAllEnvs();
    }
    const body = JSON.parse(sent[0]!) as Record<string, unknown>;
    expect(Object.keys(body)).toContain("metadata");
    expect(body).toMatchObject({ error: "worker said [redacted]", metadata: { failedByWorkerId: "w1" } });
  });
});

// Census at r11: cli-main's memory posts and injected delegated-work eval/optimization/receipt writers;
// omega-server-client's run/release/mailbox/artifact/admission/recovery writers; permissions-command;
// portable-command; realtime-command and runtime-session-command (both alias the same protected sink).
const recordEndpoints = [
  "/releases", "/runs/claim-next", "/runs/run-1/complete", "/runs/run-1/fail",
  "/agent-mailboxes", "/agent-mailboxes/session-1/deliveries", "/agent-mailboxes/session-1/claim",
  "/agent-mailbox-deliveries/delivery-1/ack", "/delegated-work-artifacts", "/worker-runtime-admissions",
  "/workers/recovery-plan", "/workers/apply-recovery", "/delegated-work-artifacts/record-1/memory",
  "/delegated-work-artifacts/record-1/dispatch-run-eval", "/delegated-work-artifacts/record-1/worker-pool-eval",
  "/delegated-work-team-optimizations", "/delegated-work-artifacts/record-1/review",
  "/delegated-work-artifacts/record-1/merge", "/delegated-work-artifacts/record-1/rest",
  "/tool-permissions/permission-1/decision", "/portable/replay", "/realtime/sessions",
  "/realtime/sessions/session-1/turn", "/realtime/sessions/session-1/transport-stats",
  "/realtime/sessions/session-1/interrupt", "/realtime/sessions/session-1/close",
  "/runtime-sessions/session-1/communication-eval", "/runtime-sessions/session-1/orchestration-plan",
  "/runtime-sessions/session-1/orchestration-receipt"
];
const serverAuth = { enabled: false, headers: {} };

it.each(recordEndpoints)("the shared POST sink masks record string leaves at %s", async (endpoint) => {
  const body = { id: "record-1", summary: `observed ${KEY}`, metadata: { [KEY]: `nested ${KEY}`, tags: [KEY, "safe"], n: 2 } };
  await serverClient.postServerJson("https://omega.example.invalid", endpoint, body, serverAuth);
  expect(JSON.parse(sent[0]!)).toEqual(body);
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await serverClient.postServerJson("https://omega.example.invalid", endpoint, body, serverAuth);
  expect(JSON.parse(sent[1]!)).toEqual({ id: "record-1", summary: "observed [redacted]", metadata: { [KEY]: "nested [redacted]", tags: ["[redacted]", "safe"], n: 2 } });
  expect(body.summary).toBe(`observed ${KEY}`);
});

it("captures the delegated-work review summary at its actual endpoint, without renaming record fields", async () => {
  const paths: string[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    paths.push(new URL(String(url)).pathname);
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ delegatedWorkArtifact: { id: "review-1" } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const body = { reviewRecordId: "review-1", summary: `review quoted ${KEY}`, findings: [{ severity: "warning", summary: KEY }], recordMetadata: { [KEY]: KEY } };
  await serverClient.postServerJson("https://omega.example.invalid", "/delegated-work-artifacts/session-1/review", body, serverAuth, fetchImpl);
  expect(JSON.parse(sent[0]!)).toEqual(body);
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await serverClient.postServerJson("https://omega.example.invalid", "/delegated-work-artifacts/session-1/review", body, serverAuth, fetchImpl);
  expect(paths).toEqual(["/delegated-work-artifacts/session-1/review", "/delegated-work-artifacts/session-1/review"]);
  expect(JSON.parse(sent[1]!)).toEqual({ reviewRecordId: "review-1", summary: "review quoted [redacted]", findings: [{ severity: "warning", summary: "[redacted]" }], recordMetadata: { [KEY]: "[redacted]" } });
});

it("masks cleaned mailbox-claim metadata, not just delivery or acknowledgement wrappers", async () => {
  const paths: string[] = [];
  vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
    paths.push(new URL(String(url)).pathname);
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ claimed: false }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  const body = { workerId: "worker-1", metadata: { note: `claim quoted ${KEY}`, [KEY]: KEY }, absent: undefined };
  await serverClient.claimRemoteAgentMailboxDelivery("https://omega.example.invalid", serverAuth, "session/1", body);
  expect(JSON.parse(sent[0]!)).toEqual({ workerId: "worker-1", metadata: body.metadata });
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await serverClient.claimRemoteAgentMailboxDelivery("https://omega.example.invalid", serverAuth, "session/1", body);
  expect(paths).toEqual(["/agent-mailboxes/session%2F1/claim", "/agent-mailboxes/session%2F1/claim"]);
  expect(JSON.parse(sent[1]!)).toEqual({ workerId: "worker-1", metadata: { note: "claim quoted [redacted]", [KEY]: "[redacted]" } });
});

it("masks recovery plan and execution record bodies through their existing wrappers", async () => {
  const body = { reason: `worker failed with ${KEY}`, metadata: { trace: KEY } };
  await serverClient.planRemoteWorkerRecovery("https://omega.example.invalid", serverAuth, body);
  await serverClient.applyRemoteWorkerRecovery("https://omega.example.invalid", serverAuth, body);
  expect(sent.map((text) => JSON.parse(text))).toEqual([body, body]);
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await serverClient.planRemoteWorkerRecovery("https://omega.example.invalid", serverAuth, body);
  await serverClient.applyRemoteWorkerRecovery("https://omega.example.invalid", serverAuth, body);
  expect(sent.slice(2).map((text) => JSON.parse(text))).toEqual(Array.from({ length: 2 }, () => ({ reason: "worker failed with [redacted]", metadata: { trace: "[redacted]" } })));
});

it("keeps workflow inputs and user prompts exact while protecting adjacent realtime record metadata", async () => {
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  const workflow = { input: { text: KEY }, workflow: { id: "workflow-1" }, metadata: { suppliedByUser: KEY } };
  await serverClient.postServerJson("https://omega.example.invalid", "/workflows/run", workflow, serverAuth);
  expect(JSON.parse(sent[0]!)).toEqual(workflow);
  const input = { text: KEY, parts: [{ type: "text", text: KEY }] };
  await serverClient.postServerJson("https://omega.example.invalid", "/realtime/sessions/session-1/input", { input, source: "user", metadata: { note: KEY } }, serverAuth);
  expect(JSON.parse(sent[1]!)).toEqual({ input, source: "user", metadata: { note: "[redacted]" } });
  await serverClient.postServerJson("https://omega.example.invalid", "/realtime/sessions/session-1/signal", { signal: { kind: "transcript", text: KEY, metadata: { note: KEY } } }, serverAuth);
  expect(JSON.parse(sent[2]!)).toEqual({ signal: { kind: "transcript", text: KEY, metadata: { note: "[redacted]" } } });
  const frames = [{ data: KEY, timestampMs: 1 }];
  await serverClient.postServerJson("https://omega.example.invalid", "/realtime/sessions/session-1/media-frame-speech-input", { frames, metadata: { note: KEY } }, serverAuth);
  expect(JSON.parse(sent[3]!)).toEqual({ frames, metadata: { note: "[redacted]" } });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import * as serverClient from "./omega-server-client.js";

// Direct transports need captured-body coverage: exercising postServerJson alone misses these sinks.
it.each(["--metadata-json", "--metadata-file"])("realtime --stream masks %s records, not frames, and leaves clean wire bytes alone", async (metadataFlag) => {
  const requests: { pathname: string; body: string; accept: string | null }[] = [];
  const io = {
    stdout: { write: () => true },
    fetch: (async (url: unknown, init?: RequestInit) => {
      requests.push({ pathname: new URL(String(url)).pathname, body: String(init?.body ?? ""), accept: new Headers(init?.headers).get("accept") });
      return new Response('event: realtime.media_frame_speech_input.result\ndata: {"result":{"completed":true}}\n\n', { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch
  };
  const frames = [{ kind: "audio", data: KEY, timestampMs: 7 }];
  const metadata = { note: `transcript debug ${KEY}`, nested: { value: KEY }, safe: "kept" };
  const send = async (frameBody: typeof frames, record: typeof metadata): Promise<void> => {
    const metadataPath = path.join(home, "stream-metadata.json");
    if (metadataFlag === "--metadata-file") await writeFile(metadataPath, JSON.stringify(record));
    expect(await realtimeCommand([
      "media-frame-speech-input", "session/1", "--server", "https://omega.example.invalid",
      "--frames-json", JSON.stringify(frameBody), metadataFlag,
      metadataFlag === "--metadata-file" ? metadataPath : JSON.stringify(record), "--stream", "--json"
    ], io)).toBe(0);
  };
  await send(frames, metadata);
  expect(requests[0]!.body).toBe(JSON.stringify({ frames, metadata, stream: true }));
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await send(frames, metadata);
  expect(requests[1]!.body).toBe(JSON.stringify({ frames, metadata: { note: "transcript debug [redacted]", nested: { value: "[redacted]" }, safe: "kept" }, stream: true }));
  expect(JSON.parse(requests[1]!.body).frames).toEqual(frames);
  const safeFrames = [{ kind: "audio", data: "AQ==", timestampMs: 7 }];
  const safeMetadata = { note: "ordinary transcript", nested: { value: "ordinary value" }, safe: "kept" };
  await send(safeFrames, safeMetadata);
  expect(requests[2]!.body).toBe(JSON.stringify({ frames: safeFrames, metadata: safeMetadata, stream: true }));
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request.pathname).toBe("/realtime/sessions/session%2F1/media-frame-speech-input");
    expect(request.accept).toBe("text/event-stream");
  }
});

it("realtime command input and signal prompts stay exact beside masked record metadata", async () => {
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  const io = { stdout: { write: () => true } };
  const common = ["session/1", "--server", "https://omega.example.invalid", "--text", KEY, "--metadata-json", JSON.stringify({ note: KEY }), "--json"];
  expect(await realtimeCommand(["input", ...common], io)).toBe(0);
  expect(await realtimeCommand(["signal", ...common, "--kind", "transcript"], io)).toBe(0);
  expect(sent.map((body) => JSON.parse(body))).toEqual([
    { input: KEY, metadata: { note: "[redacted]" } },
    { signal: { kind: "transcript", text: KEY, metadata: { note: "[redacted]" } } }
  ]);
});

it.each(["process", "promotion"])("the OS %s record transport masks reasons and preserves a clean body byte-for-byte", async (kind) => {
  const paths: string[] = [];
  const io = {
    stdout: { write: () => true }, stderr: { write: () => true }, env: {},
    fetch: (async (url: unknown, init?: RequestInit) => {
      paths.push(new URL(String(url)).pathname);
      sent.push(String(init?.body ?? ""));
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as typeof fetch
  };
  const send = async (reason: string): Promise<void> => {
    const verb = kind === "process" ? ["processes", "pause", "process/1"] : ["promotions", "rollback", "promotion/1"];
    expect(await osCommand([...verb, "--reason", reason, "--actor", "worker-1", "--url", "https://omega.example.invalid", "--json"], io)).toBe(0);
  };
  await send(`observed ${KEY}`);
  expect(sent[0]).toBe(JSON.stringify({ reason: `observed ${KEY}`, actor: "worker-1" }));
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await send(`observed ${KEY}`);
  expect(sent[1]).toBe(JSON.stringify({ reason: "observed [redacted]", actor: "worker-1" }));
  await send("ordinary reason");
  expect(sent[2]).toBe(JSON.stringify({ reason: "ordinary reason", actor: "worker-1" }));
  expect(paths).toEqual(Array.from({ length: 3 }, () => kind === "process" ? "/os/processes/process%2F1/pause" : "/os/promotions/promotion%2F1/rollback"));
});

it("OS credential provisioning stays exact while the neighbouring subscription description is masked", async () => {
  const paths: string[] = [];
  const io = {
    stdout: { write: () => true }, stderr: { write: () => true }, env: { OMEGA_TEST_RECORD_TOKEN: KEY },
    fetch: (async (url: unknown, init?: RequestInit) => {
      paths.push(new URL(String(url)).pathname);
      sent.push(String(init?.body ?? ""));
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as typeof fetch
  };
  const target = ["--server", "https://omega.example.invalid", "--json"];
  const subscription = ["channels", "subscribe", "channel/1", "--url", "https://hooks.example.invalid/events", "--description", `delivery ${KEY}`, "--signing-secret-env", "OMEGA_TEST_RECORD_TOKEN", ...target];
  expect(await osCommand(subscription, io)).toBe(0);
  expect(JSON.parse(sent[0]!)).toEqual({ url: "https://hooks.example.invalid/events", description: "delivery [redacted]", signingSecret: KEY });
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  expect(await osCommand(subscription, io)).toBe(0);
  expect(JSON.parse(sent[1]!)).toEqual({ url: "https://hooks.example.invalid/events", description: "delivery [redacted]", signingSecret: KEY });
  for (const verb of ["connect", "rotate"]) {
    expect(await osCommand(["connectors", "api-key", verb, "connector/1", "--agent", "worker-1", "--credential-env", "OMEGA_TEST_RECORD_TOKEN", ...target], io)).toBe(0);
  }
  expect(await osCommand(["channels", "rotate-secret", "channel/1", "subscription/1", "--signing-secret-env", "OMEGA_TEST_RECORD_TOKEN", ...target], io)).toBe(0);
  expect(sent.slice(2).map((body) => JSON.parse(body))).toEqual([{ agentId: "worker-1", apiKey: KEY }, { agentId: "worker-1", apiKey: KEY }, { signingSecret: KEY }]);
  expect(paths).toEqual([
    "/os/channels/channel%2F1/subscriptions", "/os/channels/channel%2F1/subscriptions",
    "/os/connectors/connector%2F1/api-key/connect", "/os/connectors/connector%2F1/api-key/rotate",
    "/os/channels/channel%2F1/subscriptions/subscription%2F1/signing-secret"
  ]);
});

it("account run POST masks adjacent record leaves, not its prompt or authorization header", async () => {
  const requests: { pathname: string; body: string; authorization: string | null }[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    if (init?.body !== undefined) requests.push({ pathname: new URL(String(url)).pathname, body: String(init.body), authorization: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify({ conversation: { id: "conversation-1", status: "done" } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const token = new RedactedSecret(KEY);
  await runAttached("https://omega.example.invalid", token, { prompt: KEY, agentId: KEY }, fetchImpl);
  expect(requests[0]!.body).toBe(JSON.stringify({ input: KEY, agentId: "[redacted]" }));
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await runAttached("https://omega.example.invalid", token, { prompt: KEY, agentId: KEY }, fetchImpl);
  expect(requests[1]!.body).toBe(JSON.stringify({ input: KEY, agentId: "[redacted]" }));
  await runAttached("https://omega.example.invalid", token, { prompt: "ordinary prompt", agentId: "worker-1" }, fetchImpl);
  expect(requests[2]!.body).toBe(JSON.stringify({ input: "ordinary prompt", agentId: "worker-1" }));
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request.pathname).toBe("/workspace/conversations");
    expect(request.authorization).toBe(`Bearer ${KEY}`);
  }
});

it("workflow streaming is an exact input transport, not a record writer", async () => {
  const body = { input: { text: KEY }, workflow: { id: "workflow-1" }, metadata: { suppliedByUser: KEY } };
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  vi.stubGlobal("fetch", (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return new Response('event: workflow.result\ndata: {"workflowRun":{"id":"workflow-1","status":"completed","steps":[]}}\n\n', { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch);
  await serverClient.postRemoteWorkflowRunStream("https://omega.example.invalid", serverAuth, body, { streamEvents: [] });
  expect(sent).toEqual([JSON.stringify(body)]);
});

// These existing public APIs keep the red test compilable before the shared sanitizer is exported.
import { realtimeCommand } from "./realtime-command.js";
import { osCommand } from "./os-command.js";
import { runAttached } from "./account/run-client.js";
import { RedactedSecret } from "./connect/redacted-secret.js";

it("the exported body sanitizer scopes credential and prompt exemptions to their intended endpoints", () => {
  const mask = (serverClient as unknown as { readonly maskServerPostBody?: (pathname: string, body: core.JsonObject) => core.JsonObject }).maskServerPostBody;
  expect(typeof mask).toBe("function");
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  const body = { input: KEY, apiKey: KEY, signingSecret: KEY, metadata: { note: KEY } };
  const masked = { input: "[redacted]", apiKey: "[redacted]", signingSecret: "[redacted]", metadata: { note: "[redacted]" } };
  for (const endpoint of ["/records", "/os/connectors/connector-1/api-key/remount", "/os/channels/channel-1/subscriptions/subscription-1/test", "/workspace/conversations/conversation-1/cancel"]) {
    expect(mask!(endpoint, body)).toEqual(masked);
  }
  expect(mask!("/os/connectors/connector-1/api-key/connect", body)).toEqual({ ...masked, apiKey: KEY });
  expect(mask!("/os/channels/channel-1/subscriptions", body)).toEqual({ ...masked, signingSecret: KEY });
  expect(mask!("/workspace/conversations/conversation%2F1/messages", body)).toEqual({ ...masked, input: KEY });
  expect(body).toEqual({ input: KEY, apiKey: KEY, signingSecret: KEY, metadata: { note: KEY } });
});

it.each([false, true])("media speech keeps its transcription prompt exact alongside masked records (stream=%s)", async (stream) => {
  const io = {
    stdout: { write: () => true },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      sent.push(String(init?.body ?? ""));
      return stream
        ? new Response('event: realtime.media_frame_speech_input.result\ndata: {"result":{"completed":true}}\n\n', { headers: { "content-type": "text/event-stream" } })
        : new Response('{"result":{"completed":true}}', { headers: { "content-type": "application/json" } });
    }) as typeof fetch
  };
  const frames = [{ kind: "audio", data: KEY }];
  const metadata = { note: KEY };
  const transcribe = { prompt: `Say ${KEY} exactly`, filename: `${KEY}.wav`, language: "en" };
  const send = async (frameBody: typeof frames, record: typeof metadata, transcription: typeof transcribe): Promise<void> => {
    expect(await realtimeCommand([
      "media-frame-speech-input", "session/1", "--server", "https://omega.example.invalid",
      "--frames-json", JSON.stringify(frameBody), "--metadata-json", JSON.stringify(record),
      "--transcribe-json", JSON.stringify(transcription), ...(stream ? ["--stream"] : []), "--json"
    ], io)).toBe(0);
  };
  const streamField = stream ? { stream: true } : {};
  await send(frames, metadata, transcribe);
  expect(sent[0]).toBe(JSON.stringify({ frames, metadata, transcribe, ...streamField }));
  api.registerKnownSecretValuesSource?.(() => [KEY]);
  await send(frames, metadata, transcribe);
  expect(sent[1]).toBe(JSON.stringify({ frames, metadata: { note: "[redacted]" }, transcribe: { ...transcribe, filename: "[redacted].wav" }, ...streamField }));
  const safeFrames = [{ kind: "audio", data: "AQ==" }];
  const safeMetadata = { note: "ordinary note" };
  const safeTranscribe = { prompt: "ordinary prompt", filename: "speech.wav", language: "en" };
  await send(safeFrames, safeMetadata, safeTranscribe);
  expect(sent[2]).toBe(JSON.stringify({ frames: safeFrames, metadata: safeMetadata, transcribe: safeTranscribe, ...streamField }));
  expect(sent).toHaveLength(3);
});

it("OS masks an argv API key in a reason without registering it, not its authorization header", async () => {
  api.resetKnownSecretValuesSourcesForTests?.();
  const key = "synthetic-local-argv+credential==";
  const requests: { body: string; authorization: string | null }[] = [];
  const io = {
    stdout: { write: () => true }, stderr: { write: () => true }, env: {},
    fetch: (async (_url: unknown, init?: RequestInit) => {
      requests.push({ body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("authorization") });
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as typeof fetch
  };
  const args = ["processes", "pause", "process-1", "--reason", `failed using ${key} (${encodeURIComponent(key)})`, "--url", "https://omega.example.invalid", "--json"];
  expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
  expect(await osCommand(args, io)).toBe(0);
  expect(JSON.parse(requests[0]!.body).reason).toBe(`failed using ${key} (${encodeURIComponent(key)})`);
  expect(await osCommand([...args, "--api-key", key], io)).toBe(0);
  expect(JSON.parse(requests[1]!.body)).toEqual({ reason: "failed using [redacted] ([redacted])" });
  expect(requests[1]!.authorization).toBe(`Bearer ${key}`);
  expect(await osCommand(args, io)).toBe(0);
  expect(requests[2]!.body).toBe(requests[0]!.body);
  expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
});

it("OS masks a signing secret from a neutral env name in its description without changing provisioning", async () => {
  api.resetKnownSecretValuesSourcesForTests?.();
  const key = 'synthetic-local-signing"value\\tail';
  const requests: { body: string; authorization: string | null }[] = [];
  const io = {
    stdout: { write: () => true }, stderr: { write: () => true }, env: { OMEGA_TEST_DELIVERY_MATERIAL: key },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      requests.push({ body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("authorization") });
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as typeof fetch
  };
  const args = ["channels", "subscribe", "channel-1", "--url", "https://hooks.example.invalid/events", "--description", `delivery ${key} (${JSON.stringify(key).slice(1, -1)})`, "--server", "https://omega.example.invalid", "--json"];
  expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
  expect(await osCommand(args, io)).toBe(0);
  expect(JSON.parse(requests[0]!.body).description).toContain(key);
  expect(await osCommand([...args, "--signing-secret-env", "OMEGA_TEST_DELIVERY_MATERIAL"], io)).toBe(0);
  expect(JSON.parse(requests[1]!.body)).toEqual({ url: "https://hooks.example.invalid/events", description: "delivery [redacted] ([redacted])", signingSecret: key });
  expect(requests[1]!.authorization).toBeNull();
  expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
});

it("the shared POST sink uses its request-local Bearer without registering it or altering headers", async () => {
  api.resetKnownSecretValuesSourcesForTests?.();
  const key = "synthetic-local-shared-credential";
  const headers = { Authorization: `Bearer ${key}`, "x-request-id": "ordinary-id" };
  const requests: { body: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    requests.push({ body: String(init?.body ?? ""), headers: init?.headers as Record<string, string> });
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const body = { note: key, metadata: { nested: key }, input: key };
  await serverClient.postServerJson("https://omega.example.invalid", "/records", body, serverAuth, fetchImpl);
  expect(JSON.parse(requests[0]!.body)).toEqual(body);
  await serverClient.postServerJson("https://omega.example.invalid", "/records", body, { enabled: true, headers }, fetchImpl);
  expect(JSON.parse(requests[1]!.body)).toEqual({ note: "[redacted]", metadata: { nested: "[redacted]" }, input: "[redacted]" });
  expect(requests[1]!.headers).toEqual({ "content-type": "application/json", ...headers });
  expect(headers.Authorization).toBe(`Bearer ${key}`);
  expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
});

it.each([false, true])("realtime uses neutral-env request credentials for records, not media or prompts (stream=%s)", async (stream) => {
  api.resetKnownSecretValuesSourcesForTests?.();
  const key = "synthetic-local-realtime-credential";
  vi.stubEnv("OMEGA_TEST_WIRE_MATERIAL", key);
  const requests: { body: string; authorization: string | null }[] = [];
  const io = {
    stdout: { write: () => true },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      requests.push({ body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("authorization") });
      return stream
        ? new Response('event: realtime.media_frame_speech_input.result\ndata: {"result":{"completed":true}}\n\n', { headers: { "content-type": "text/event-stream" } })
        : new Response('{"result":{"completed":true}}', { headers: { "content-type": "application/json" } });
    }) as typeof fetch
  };
  const frames = [{ kind: "audio", data: key }];
  const metadata = { note: key };
  const transcribe = { prompt: key, filename: `${key}.wav` };
  const args = ["media-frame-speech-input", "session-1", "--server", "https://omega.example.invalid", "--frames-json", JSON.stringify(frames), "--metadata-json", JSON.stringify(metadata), "--transcribe-json", JSON.stringify(transcribe), ...(stream ? ["--stream"] : []), "--json"];
  try {
    expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
    expect(await realtimeCommand(args, io)).toBe(0);
    expect(JSON.parse(requests[0]!.body)).toEqual({ frames, metadata, transcribe, ...(stream ? { stream: true } : {}) });
    expect(await realtimeCommand([...args, "--server-api-key-env", "OMEGA_TEST_WIRE_MATERIAL"], io)).toBe(0);
    expect(JSON.parse(requests[1]!.body)).toEqual({ frames, metadata: { note: "[redacted]" }, transcribe: { prompt: key, filename: "[redacted].wav" }, ...(stream ? { stream: true } : {}) });
    expect(requests[1]!.authorization).toBe(`Bearer ${key}`);
    expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("account run masks its local token in record leaves without registering it, not its prompt", async () => {
  api.resetKnownSecretValuesSourcesForTests?.();
  const key = "synthetic-local-account-credential";
  const requests: { body: string; authorization: string | null }[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    if (init?.body !== undefined) requests.push({ body: String(init.body), authorization: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify({ conversation: { id: "conversation-1", status: "done" } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  await runAttached("https://omega.example.invalid", new RedactedSecret("unrelated-local-account-credential"), { prompt: key, agentId: key }, fetchImpl);
  expect(JSON.parse(requests[0]!.body)).toEqual({ input: key, agentId: key });
  await runAttached("https://omega.example.invalid", new RedactedSecret(key), { prompt: key, agentId: key }, fetchImpl);
  expect(JSON.parse(requests[1]!.body)).toEqual({ input: key, agentId: "[redacted]" });
  expect(requests[1]!.authorization).toBe(`Bearer ${key}`);
  expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
});

it("request-local extras share endpoint exemptions and one credential snapshot, without registration", () => {
  const mask = (serverClient as unknown as {
    readonly maskServerPostBody?: (pathname: string, body: core.JsonObject, extraValues?: readonly string[]) => core.JsonObject;
  }).maskServerPostBody;
  expect(typeof mask).toBe("function");
  const key = "synthetic-local-extra-credential";
  const body = { input: key, apiKey: key, signingSecret: key, metadata: { note: key } };
  const masked = { input: "[redacted]", apiKey: "[redacted]", signingSecret: "[redacted]", metadata: { note: "[redacted]" } };
  expect(mask!("/records", body)).toEqual(body);
  expect(mask!("/records", body, [key])).toEqual(masked);
  expect(mask!("/os/connectors/connector-1/api-key/connect", body, [key])).toEqual({ ...masked, apiKey: key });
  expect(mask!("/os/channels/channel-1/subscriptions", body, [key])).toEqual({ ...masked, signingSecret: key });
  expect(mask!("/workspace/conversations", body, [key])).toEqual({ ...masked, input: key });
  expect(mask!("/workflows/run", body, [key])).toBe(body);
  expect(mask!("/workflows/run/stream", body, [key])).toBe(body);
  const signal = { signal: { text: key, metadata: { note: key } }, metadata: { note: key } };
  expect(mask!("/realtime/sessions/session-1/signal", signal, [key])).toEqual({ signal: { text: key, metadata: { note: "[redacted]" } }, metadata: { note: "[redacted]" } });
  expect(mask!("/records", body)).toEqual(body);
  expect(api.knownSecretValuesNow?.() ?? []).not.toContain(key);
  expect(body.metadata.note).toBe(key);
  let reads = 0;
  const remove = api.registerKnownSecretValuesSource?.(() => { reads += 1; return []; });
  try {
    mask!("/realtime/sessions/session-1/signal", signal, [key]);
    expect(reads).toBe(1);
  } finally {
    remove?.();
  }
});
