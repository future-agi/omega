import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createAgentLoopExecutor, resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import { OMEGA_AGENT_TASK_PROTOCOL, OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, type ManagedTaskExecutionContext, type ManagedTaskRecord } from "./harness-os/managed/types.js";
import type { ManagedRuntimeObservation } from "./harness-os/managed/agent-loop/observations.js";
import type { MemoryEvent, ModelProvider, ModelRequest } from "./index.js";

// Synthetic, runtime-assembled, dotted fragments: exact-value masking, not a shape-rule pass.
const KEY_A = ["sk", "agentcc", ["a5Rt2", "Lk8Wn", "Zp3Vx", "Qe7Hb"].join(".")].join("-");
const KEY_B = ["sk", "agentcc", ["b6Ys3", "Mn9Xp", "Ar4Wz", "Tf8Jc"].join(".")].join("-");
const KEY_C = ["sk", "agentcc", ["c7Zu4", "Np2Yq", "Bs5Xa", "Ug9Kd"].join(".")].join("-");
const ROOT = "https://onekey-r5.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const IMPLICIT = "groq:llama-3.3-70b";
const CODE = "future_agi_credits_off";
const envFor = (): Record<string, string> => ({ AGENTCC_API_KEY: KEY_A, AGENTCC_BASE_URL: ROOT });
const req = (): ModelRequest => ({ agent: { name: "r5", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const catalogue = (): Response => json(200, { data: [{ id: "groq/llama-3.3-70b" }] });
const refusal = (status: number, code = CODE): Response => json(status, { error: { code, type: "fixture", message: "fixture refusal" } }, { "retry-after": "120" });
const build = (spec: string, fetch: typeof globalThis.fetch, env = envFor(), retry: core.CreateProviderFromModelOptions["retry"] = false): ModelProvider =>
  core.createProviderFromModel(spec, { env, fetch, retry });
type Method = "generate" | "stream";
const methods = ["generate", "stream"] as const;
async function invoke(provider: ModelProvider, method: Method): Promise<void> {
  if (method === "generate") { await provider.generate(req()); return; }
  if (provider.stream === undefined) throw new Error("Fixture requires a streaming provider");
  for await (const _event of provider.stream(req())) { /* consume to start the asynchronous generator */ }
}
async function caught(operation: () => unknown | Promise<unknown>): Promise<unknown> {
  try { await operation(); } catch (error) { return error; }
  return undefined;
}
function backup() {
  return { id: "r5-configured-backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockRejectedValue(new Error("r5-fallback-reached")) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
interface Sent { phase: "catalogue" | "chat"; authorization: string | null; redirect: RequestRedirect | undefined }
function capture(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): Sent {
  const url = String(input);
  if (url !== `${ROOT}/models` && url !== `${ROOT}/chat/completions`) throw new Error("Unexpected fixture URL");
  return { phase: url.endsWith("/models") ? "catalogue" : "chat", authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect };
}
function captureLogs() {
  return ["log", "info", "warn", "error", "debug"].map((name) => vi.spyOn(console, name as "log").mockImplementation(() => {}));
}
function assertMasked(error: unknown, logs: ReturnType<typeof captureLogs>): void {
  expect(error).toBeInstanceOf(core.ModelProviderHttpError);
  expect(error).toMatchObject({ status: 400 });
  const surfaces = [(error as Error).message, inspect(error, { depth: 8, showHidden: true }), inspect(logs.map((log) => log.mock.calls), { depth: 8 })];
  for (const text of surfaces) for (const key of [KEY_A, KEY_B, KEY_C]) expect(text).not.toContain(key);
}
const scratch: string[] = [];
beforeEach(() => { gateway.resetOneKeyCatalogueCacheForTests(); core.resetKnownSecretValuesSourcesForTests(); });
afterEach(() => {
  gateway.resetOneKeyCatalogueCacheForTests();
  core.resetKnownSecretValuesSourcesForTests();
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("r5 credits-off contract and code-based terminal policy", () => {
  it("exports the frozen credits-off row at module and root, without a new message", () => {
    const table: Readonly<Record<string, { readonly status: number; readonly retry: string }>> = gateway.ONE_KEY_REFUSAL_CODES;
    expect(table[CODE]).toEqual({ status: 403, retry: "no-retry" });
    expect(Object.isFrozen(table[CODE])).toBe(true);
    expect(core.ONE_KEY_REFUSAL_CODES).toBe(table);
    expect(gateway.ONE_KEY_MESSAGES.ONE_KEY_GATEWAY_REFUSED).toBe("The gateway refused this request.");
    expect(Object.keys(gateway.ONE_KEY_MESSAGES)).toHaveLength(6);
  });
  it("forbids failover by gatewayCode even when status and retry label suggest a transient error", () => {
    const error = new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 429, gatewayCode: CODE, code: "ONE_KEY_GATEWAY_REFUSED", retry: "backoff" });
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
    expect(core.isOneKeyFailoverForbidden(error)).toBe(true);
  });
  for (const method of methods) {
    for (const status of [403, 429]) {
      it(`${method}: credits-off at received ${status} validates its tuple and never retries`, async () => {
        const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
        const onRetry = vi.fn();
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => json(status, { error: { code: CODE, message: "not the user remedy", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }, { "retry-after": "2" }));
        const provider = build(SPEC, fetch, envFor(), { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry });
        const error = await caught(() => invoke(provider, method));
        if (status === 403) {
          expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
          expect(error).toMatchObject({ code: "ONE_KEY_GATEWAY_REFUSED", gatewayCode: CODE, status, retry: "no-retry", replaySafe: false });
          expect((error as Error).message).toBe(`The gateway refused this request. (${status} ${CODE} for '${SPEC}')`);
        } else {
          expect(error).toBeInstanceOf(core.ModelProviderHttpError);
          expect(error).not.toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
          expect(error).not.toHaveProperty("gatewayCode");
          expect(error).not.toHaveProperty("code");
          expect(error).toMatchObject({ status, retry: "no-retry", replaySafe: false });
          expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
          expect((error as Error).message).toMatch(/check whether it was applied/i);
        }
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
        expect(onRetry).not.toHaveBeenCalled();
      });
    }
  }
  for (const mode of ["device", "managed resolver"] as const) {
    for (const method of methods) {
      for (const status of [403, 429]) {
        it(`${mode} ${method}: credits-off ${status} never calls fallback or trips the breaker`, async () => {
          const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(status));
          const primary = build(SPEC, fetch);
          const fallback = backup();
          const events: unknown[] = [];
          const routed = mode === "device"
            ? createProviderFailover({ providers: [primary, fallback], breaker: { failureThreshold: 1 }, onFailover: (event) => events.push(event) })
            : resolveRoutedProvider(primary, [fallback], { onFailover: (event) => events.push(event) });
          for (let n = 0; n < 2; n++) {
            const error = await caught(() => invoke(routed, method));
            if (status === 403) {
              expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
              expect(error).toMatchObject({ gatewayCode: CODE, status, replaySafe: false });
            } else {
              expect(error).toBeInstanceOf(core.ModelProviderHttpError);
              expect(error).not.toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
              expect(error).not.toHaveProperty("gatewayCode");
              expect(error).toMatchObject({ status, retry: "no-retry", replaySafe: false });
              expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
            }
          }
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(fallback.generate).not.toHaveBeenCalled();
          expect(events).toEqual([]);
          expect((routed as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
        });
      }
    }
  }
  it.each([403, 429])("managed executor drive: credits-off %s is terminal with no fallback or retry", async (status) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(status));
    const fallback = backup();
    const observations: ManagedRuntimeObservation[] = [];
    const outcome = await createAgentLoopExecutor({ provider: build(SPEC, fetch), fallbackProviders: [fallback], buildTools: () => [], observations: { sink: { record: (event) => observations.push(event) } } }).executeTask(managedContext());
    expect(outcome.kind).toBe("failed");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fallback.generate).not.toHaveBeenCalled();
    if (outcome.kind !== "failed") throw new Error("Expected a terminal refusal");
    expect(outcome.result.failureReason).toContain(CODE);
    const terminal = observations.filter((event) => event.kind === "run.failed" && event.data.protocol === "omega-managed-terminal-failure/v1");
    expect(terminal).toHaveLength(1);
    expect(JSON.stringify(terminal[0]!.data)).toContain(status === 403 ? "OneKeyGatewayRefusalError" : "OneKeyGatewayNoCodeError");
    expect(observations.some((event) => event.kind === "model.route.failover" || event.kind === "model.retry")).toBe(false);
  });
});

describe("r5 one credential snapshot per gateway attempt", () => {
  it("control: every synthetic key is valid but matches no shape-only masking rule", () => {
    const once = (pattern: RegExp): RegExp => new RegExp(pattern.source, pattern.flags.replace("g", ""));
    for (const key of [KEY_A, KEY_B, KEY_C]) {
      expect(key.length).toBeGreaterThanOrEqual(16);
      expect(/^sk-agentcc-[\x21-\x7E]+$/.test(key)).toBe(true);
      for (const pattern of core.SECRET_VALUE_PATTERNS) expect(once(pattern).test(key)).toBe(false);
      for (const [pattern] of core.SECRET_TEXT_REDACTION_RULES) expect(once(pattern).test(key)).toBe(false);
    }
  });
  for (const method of methods) {
    for (const spec of [SPEC, IMPLICIT]) {
      it(`${method} ${spec}: immediate A-to-B rotation masks the actual bearer and aligns catalogue/chat`, async () => {
        const env = envFor();
        const logs = captureLogs();
        const sent: Sent[] = [];
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
          const row = capture(input, init); sent.push(row);
          if (row.phase === "catalogue") return catalogue();
          return json(400, { error: { code: "fixture_non_table", message: `${row.authorization} | ${env.AGENTCC_API_KEY}` } });
        });
        const provider = build(spec, fetch, env, false);
        const operation = caught(() => invoke(provider, method));
        env.AGENTCC_API_KEY = KEY_B; // before authHeader's awaits resume
        const error = await operation;
        assertMasked(error, logs);
        expect(sent).toEqual((spec === IMPLICIT ? ["catalogue", "chat"] : ["chat"]).map((phase) => ({ phase, authorization: `Bearer ${KEY_B}`, redirect: "error" })));
      });
    }
    it(`${method}: pending catalogue rotation keeps the sent key and per-key cache coherent`, async () => {
      const env = envFor();
      const logs = captureLogs();
      const entered = deferred<void>();
      const release = deferred<void>();
      const sent: Sent[] = [];
      let firstCatalogue = true;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
        const row = capture(input, init); sent.push(row);
        if (row.phase === "catalogue") {
          if (firstCatalogue) { firstCatalogue = false; entered.resolve(undefined); await release.promise; }
          return catalogue();
        }
        return json(400, { error: { code: "fixture_non_table", message: `${row.authorization} | ${env.AGENTCC_API_KEY}` } });
      });
      const provider = build(IMPLICIT, fetch, env, false);
      const operation = caught(() => invoke(provider, method));
      env.AGENTCC_API_KEY = KEY_B;
      await entered.promise; // snapshot B is already authorizing the pending catalogue
      env.AGENTCC_API_KEY = KEY_C;
      release.resolve(undefined);
      assertMasked(await operation, logs);
      // C must not consume B's cache entry; a later B call must reuse exactly B's entry.
      assertMasked(await caught(() => invoke(provider, method)), logs);
      env.AGENTCC_API_KEY = KEY_B;
      assertMasked(await caught(() => invoke(provider, method)), logs);
      expect(sent).toEqual([
        { phase: "catalogue", authorization: `Bearer ${KEY_B}`, redirect: "error" },
        { phase: "chat", authorization: `Bearer ${KEY_B}`, redirect: "error" },
        { phase: "catalogue", authorization: `Bearer ${KEY_C}`, redirect: "error" },
        { phase: "chat", authorization: `Bearer ${KEY_C}`, redirect: "error" },
        { phase: "chat", authorization: `Bearer ${KEY_B}`, redirect: "error" }
      ]);
    });
    for (const spec of [SPEC, IMPLICIT]) {
      it(`${method} ${spec}: in-flight resend retains the snapshot through a sleep-time rotation`, async () => {
        const env = envFor();
        const logs = captureLogs();
        const sent: Sent[] = [];
        let chats = 0;
        let permitResend = false;
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
          const row = capture(input, init); sent.push(row);
          if (row.phase === "catalogue") return catalogue();
          if (++chats === 1) return json(402, { error: { code: "managed_credits_insufficient", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }, { "retry-after": "2", ...(permitResend ? { "x-agentcc-dispatched": "false" } : {}) });
          return json(400, { error: { code: "fixture_non_table", message: `${row.authorization} | ${env.AGENTCC_API_KEY}` } });
        });
        const sleep = vi.fn<(ms: number) => Promise<void>>().mockImplementation(async () => { env.AGENTCC_API_KEY = KEY_C; });
        const onRetry = vi.fn();
        const provider = build(spec, fetch, env, { maxRetries: 3, sleep, onRetry });
        const operation = caught(() => invoke(provider, method));
        env.AGENTCC_API_KEY = KEY_B;
        const error = await operation;
        // Q2: body in-flight metadata cannot trigger the sleep-time rotation or a resend.
        expect(error).toMatchObject({ status: 402, gatewayCode: "managed_credits_insufficient", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
        expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
        expect(sleep).not.toHaveBeenCalled();
        expect(onRetry).not.toHaveBeenCalled();
        expect(env.AGENTCC_API_KEY).toBe(KEY_B);
        expect(sent).toEqual((spec === IMPLICIT ? ["catalogue", "chat"] : ["chat"]).map((phase) => ({ phase, authorization: `Bearer ${KEY_B}`, redirect: "error" })));
        for (const key of [KEY_A, KEY_B, KEY_C]) expect(inspect(error, { depth: 8, showHidden: true })).not.toContain(key);
        // Keep the original snapshot-through-rotation property as an explicit-false positive control.
        permitResend = true; chats = 0; sent.splice(0);
        gateway.resetOneKeyCatalogueCacheForTests();
        env.AGENTCC_API_KEY = KEY_A;
        const permitted = caught(() => invoke(provider, method));
        env.AGENTCC_API_KEY = KEY_B;
        const permittedError = await permitted;
        assertMasked(permittedError, logs);
        expect(permittedError).toMatchObject({ replaySafe: false });
        expect(sleep).toHaveBeenCalledExactlyOnceWith(2000);
        expect(onRetry).not.toHaveBeenCalled();
        expect(sent).toEqual((spec === IMPLICIT ? ["catalogue", "chat", "chat"] : ["chat", "chat"]).map((phase) => ({ phase, authorization: `Bearer ${KEY_B}`, redirect: "error" })));
      });
    }
    it(`${method}: control: invalid boundary snapshot fails value-free without sending the earlier valid bearer`, async () => {
      const env = envFor();
      const fetch = vi.fn<typeof globalThis.fetch>();
      const provider = build(SPEC, fetch, env, false);
      const operation = caught(() => invoke(provider, method));
      env.AGENTCC_API_KEY = ["invalid", "boundary", "value"].join(" ");
      const error = await operation;
      expect(error).toMatchObject({ code: "ONE_KEY_NOT_A_GATEWAY_KEY", replaySafe: false });
      expect(fetch).not.toHaveBeenCalled();
      const text = inspect(error, { depth: 8, showHidden: true });
      expect(text).not.toContain(KEY_A);
      expect(text).not.toContain(env.AGENTCC_API_KEY);
    });
  }
});

function managedContext(): ManagedTaskExecutionContext {
  const rootDir = mkdtempSync(join(tmpdir(), "omega-onekey-r5-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-r5", agentId: "worker", ownerAccountId: "account-r5", title: "Fixture", status: "running",
    input: { kind: "agent-goal", goal: "Do the thing." },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-r5", rootTaskId: "task-r5", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: "2026-11-06T00:00:00.000Z", updatedAt: "2026-11-06T00:00:00.000Z", stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Fixture", purpose: "Hermetic one-key fixture.", accountId: "account-r5",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-r5", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" }
  });
  let sequence = 0;
  return {
    task, spec, deployment: { processId: "process-r5", version: 1 },
    workspace: { id: "workspace-r5", rootDir, providerId: "local-r5", createdAt: "2026-11-06T00:00:00.000Z" },
    sandbox: { kind: "local", supportsHostWorkspaceFilesystem: true, collectArtifacts: async () => [] },
    appendMemory: () => ({ id: `memory-${++sequence}` }) as MemoryEvent,
    recallMemory: async () => ({ protocol: "omega-memory-pack/v0", packedAt: "2026-11-06T00:00:00.000Z", tokenBudget: 1024, tokensUsed: 0, items: [], dropped: [] }),
    recordModelAttempt: async () => "created", recordModelUsage: async () => "created", commitStep: async () => {}
  } as unknown as ManagedTaskExecutionContext;
}
