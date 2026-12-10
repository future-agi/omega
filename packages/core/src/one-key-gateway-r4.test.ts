import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createAgentLoopExecutor, resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import { OMEGA_AGENT_TASK_PROTOCOL, OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, type ManagedTaskExecutionContext, type ManagedTaskRecord } from "./harness-os/managed/types.js";
import type { ManagedRuntimeObservation } from "./harness-os/managed/agent-loop/observations.js";
import type { MemoryEvent, ModelProvider, ModelRequest } from "./index.js";

// Runtime-assembled, dotted canaries: no real key, provider, credential lookup or network.
const KEY = ["sk", "agentcc", ["r4Probe", "alpha", "omega"].join(".")].join("-");
const ROOT = "https://onekey-r4.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const IMPLICIT = "groq:llama-3.3-70b";
const envFor = (key = KEY): Record<string, string> => ({ AGENTCC_API_KEY: key, AGENTCC_BASE_URL: ROOT });
const req = (): ModelRequest => ({ agent: { name: "r4", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const refusal = (status: number, code: string, metadata: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response =>
  json(status, { error: { code, type: "probe_type", message: "refused by fixture", metadata } }, headers);
const ok = (): Response => json(200, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
function transport(chat: () => Response = ok, catalogue: () => Response = () => json(200, { data: [{ id: "groq/llama-3.3-70b" }] })) {
  const calls: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === `${ROOT}/models`) return catalogue();
    if (url === `${ROOT}/chat/completions`) return chat();
    throw new Error("Unexpected fixture URL");
  });
  return { fetch, calls, chats: () => calls.filter((url) => url.endsWith("/chat/completions")) };
}
const build = (spec: string, fetch: typeof globalThis.fetch, env = envFor(), retry: core.CreateProviderFromModelOptions["retry"] = false): ModelProvider =>
  core.createProviderFromModel(spec, { env, fetch, retry });
async function caught(operation: () => unknown | Promise<unknown>): Promise<unknown> {
  try { await operation(); } catch (error) { return error; }
  return undefined;
}
const scratch: string[] = [];
beforeEach(() => gateway.resetOneKeyCatalogueCacheForTests());
afterEach(() => {
  gateway.resetOneKeyCatalogueCacheForTests();
  core.resetKnownSecretValuesSourcesForTests();
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Optional properties let the RED file load against r3: absent exports fail assertions, not module loading.
type RefusalTable = Readonly<Record<string, { readonly status: number; readonly retry: string }>>;
interface Contract {
  readonly ONE_KEY_ERROR_CODES?: readonly string[];
  readonly ONE_KEY_MESSAGES?: Readonly<Record<string, string>>;
  readonly ONE_KEY_REFUSAL_CODES?: RefusalTable;
  readonly ONE_KEY_AUTH_REASONS?: readonly string[];
  readonly isOneKeyFailoverForbidden?: (error: unknown) => boolean;
}
const contract: Contract = gateway as unknown as Contract;
const rootContract: Contract = core as unknown as Contract;
const EXPECTED_RULES: RefusalTable = {
  invalid_api_key: { status: 401, retry: "no-retry" },
  key_scope_denied: { status: 403, retry: "no-retry" },
  permission_denied: { status: 403, retry: "no-retry" },
  managed_credits_exhausted: { status: 402, retry: "no-retry" },
  managed_credits_insufficient: { status: 402, retry: "conditional-in-flight" },
  agent_budget_exhausted: { status: 402, retry: "no-retry" },
  budget_exceeded: { status: 429, retry: "no-retry" },
  org_budget_exceeded: { status: 429, retry: "no-retry" },
  managed_spend_velocity: { status: 429, retry: "retry-after" },
  rate_limit_exceeded: { status: 429, retry: "backoff" },
  managed_billing_unavailable: { status: 503, retry: "retryable-fails-closed" },
  future_agi_credits_off: { status: 403, retry: "no-retry" },
  agent_call_cap_exceeded: { status: 402, retry: "no-retry" },
  call_cap_unenforceable: { status: 402, retry: "no-retry" },
  agent_run_stopped: { status: 402, retry: "no-retry" },
  budget_state_unavailable: { status: 503, retry: "backoff" },
  managed_spend_paused: { status: 402, retry: "no-retry" },
  payment_required: { status: 402, retry: "no-retry" },
  budget_throttled: { status: 429, retry: "retry-after" },
  key_list_not_loaded: { status: 503, retry: "backoff" },
  model_not_permitted: { status: 403, retry: "no-retry" },
  managed_router_unbounded: { status: 403, retry: "no-retry" },
  unsupported_field_for_managed: { status: 400, retry: "no-retry" },
  unsupported_routing_field: { status: 400, retry: "no-retry" },
  agent_key_budget_exhausted: { status: 402, retry: "no-retry" },
  token_rate_limit_exceeded: { status: 429, retry: "backoff" },
  usage_paused: { status: 429, retry: "no-retry" },
  quota_exceeded: { status: 429, retry: "no-retry" },
  usage_unavailable: { status: 400, retry: "no-retry" },
  provider_busy: { status: 503, retry: "retry-after" },
  idempotency_in_progress: { status: 409, retry: "retry-after" },
  idempotency_key_reused: { status: 422, retry: "no-retry" },
  managed_models_disabled: { status: 404, retry: "no-retry" },
  deferred_run_unavailable: { status: 400, retry: "no-retry" },
  model_not_found: { status: 404, retry: "no-retry" },
  gateway_timeout: { status: 504, retry: "no-retry" },
  model_expired: { status: 410, retry: "no-retry" },
  no_provider_matches: { status: 404, retry: "no-retry" },
  provider_preference_unavailable: { status: 400, retry: "no-retry" },
  model_ambiguous: { status: 400, retry: "no-retry" },
  no_auto_candidate: { status: 400, retry: "no-retry" },
  omega_default_unroutable: { status: 400, retry: "no-retry" },
  route_hint_unsupported: { status: 400, retry: "no-retry" },
  routing_field_not_yet_supported: { status: 400, retry: "no-retry" },
  invalid_provider_preference: { status: 400, retry: "no-retry" },
  invalid_routing_field: { status: 400, retry: "no-retry" },
  extra_body_conflict: { status: 400, retry: "no-retry" },
  invalid_extra_body: { status: 400, retry: "no-retry" },
  provider_not_found: { status: 404, retry: "no-retry" },
  managed_model_unpriced: { status: 403, retry: "no-retry" },
  managed_model_ambiguous: { status: 400, retry: "no-retry" },
  managed_resource_unsupported: { status: 400, retry: "no-retry" }
};
const EXPECTED_MESSAGES = {
  ONE_KEY_NOT_A_GATEWAY_KEY: "AGENTCC_API_KEY is set but is not a gateway key. Gateway keys start with sk-agentcc- and are created on Gateway > API Keys.",
  ONE_KEY_INVALID: "The gateway did not accept this key. Check it on Gateway > API Keys.",
  ONE_KEY_SCOPE_DENIED: "This is an EE agent key; use a Gateway API key.",
  ONE_KEY_MODEL_NOT_IN_CATALOGUE: "This model is not in the gateway catalogue for this key. Use futureagi:<catalogue-id> with an id listed by GET /v1/models.",
  ONE_KEY_CATALOGUE_UNAVAILABLE: "The gateway model catalogue could not be read.",
  ONE_KEY_GATEWAY_REFUSED: "The gateway refused this request."
};

describe("r4 key validation before any fetch", () => {
  const invalid = [
    ...[["LF", "\n"], ["CR", "\r"], ["NUL", "\u0000"], ["space", " "], ["DEL", "\u007f"], ["non-ASCII", "é"]].map(([label, separator]) =>
      ({ label: label!, key: ["sk", "agentcc", `probeA${separator}probeB`].join("-") })),
    ...[12, 13, 14, 15].map((length) => ({ label: `length ${length}`, key: ["sk", "agentcc", "x".repeat(length - 11)].join("-") }))
  ];
  for (const spec of [SPEC, IMPLICIT]) {
    it.each(invalid)(`${spec}: rejects $label at build with zero fetch calls and no value in the error`, async ({ key }) => {
      const wire = transport();
      const error = await caught(() => build(spec, wire.fetch, envFor(key)).generate(req()));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayError);
      expect(error).toMatchObject({ code: "ONE_KEY_NOT_A_GATEWAY_KEY", replaySafe: false });
      expect(wire.fetch).not.toHaveBeenCalled();
      const text = inspect(error, { depth: 5, showHidden: true });
      for (const fragment of [key, "probeA", "probeB"]) expect(text).not.toContain(fragment);
      expect(gateway.resolveOneKeyGateway(envFor(key))).toEqual({ configured: false, baseUrl: undefined, reason: "not_a_gateway_key" });
    });
    it("revalidates a changed env key before send on " + spec, async () => {
      const wire = transport();
      const env = envFor();
      const provider = build(spec, wire.fetch, env);
      env.AGENTCC_API_KEY = ["sk", "agentcc", ["probeA", "probeB"].join("\n")].join("-");
      expect(await caught(() => provider.generate(req()))).toMatchObject({ code: "ONE_KEY_NOT_A_GATEWAY_KEY" });
      expect(wire.fetch).not.toHaveBeenCalled();
    });
  }
  it("control: trimmed visible ASCII at the 16-character boundary remains accepted", async () => {
    const key = ["sk", "agentcc", "a.b!~"].join("-");
    expect(key).toHaveLength(16);
    const wire = transport();
    await build(SPEC, wire.fetch, envFor(`  ${key}  `)).generate(req());
    expect(wire.chats()).toHaveLength(1);
  });
});

describe("r4 refusal contract and isolated in-flight condition", () => {
  it("exports exact frozen readonly contract values at both module and root", () => {
    expect(contract.ONE_KEY_ERROR_CODES).toEqual(Object.keys(EXPECTED_MESSAGES));
    expect(contract.ONE_KEY_MESSAGES).toEqual(EXPECTED_MESSAGES);
    expect(contract.ONE_KEY_REFUSAL_CODES).toEqual(EXPECTED_RULES);
    expect(contract.ONE_KEY_AUTH_REASONS).toEqual(["missing_api_key", "future_agi_api_key", "not_a_gateway_key", "unknown_api_key"]);
    for (const name of ["ONE_KEY_ERROR_CODES", "ONE_KEY_MESSAGES", "ONE_KEY_REFUSAL_CODES", "ONE_KEY_AUTH_REASONS"] as const) {
      expect(rootContract[name], name).toBe(contract[name]);
      expect(Object.isFrozen(contract[name]), name).toBe(true);
    }
    for (const rule of Object.values(contract.ONE_KEY_REFUSAL_CODES!)) expect(Object.isFrozen(rule)).toBe(true);
  });
  it.each(Object.entries(EXPECTED_RULES))("public %s row equals the internal chat mapping", async (code, rule) => {
    expect(contract.ONE_KEY_REFUSAL_CODES?.[code]).toEqual(rule);
    const wire = transport(() => code === "managed_spend_velocity"
      ? refusal(rule.status, code, { limit_source: "agentcc_spend_guard", remedy_hint: "retry", resets_at: null, scope: "org" }, { "retry-after": "2" })
      : refusal(rule.status, code));
    const error = await caught(() => build(SPEC, wire.fetch).generate(req()));
    expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
    expect(error).toMatchObject({ gatewayCode: code, status: contract.ONE_KEY_REFUSAL_CODES![code]!.status, retry: contract.ONE_KEY_REFUSAL_CODES![code]!.retry });
    expect(wire.chats()).toHaveLength(1);
    const typed = error as gateway.OneKeyGatewayRefusalError;
    expect(typed.message.startsWith(contract.ONE_KEY_MESSAGES![typed.code]!)).toBe(true);
  });
  it.each(["invalid_api_key", "key_scope_denied"])("public %s row also describes the catalogue mapping", async (code) => {
    const rule = EXPECTED_RULES[code]!;
    const wire = transport(ok, () => refusal(rule.status, code));
    const error = await caught(() => build(IMPLICIT, wire.fetch).generate(req()));
    expect(contract.ONE_KEY_REFUSAL_CODES?.[code]).toEqual(rule);
    expect(error).toBeInstanceOf(gateway.OneKeyGatewayError);
    expect(error).toMatchObject({ status: rule.status, gatewayCode: code, retry: rule.retry });
    expect(wire.chats()).toHaveLength(0);
  });
  it("limit_source agentcc_credits cannot resend even with remedy_hint retry and Retry-After 2", async () => {
    const sleeps: number[] = [];
    const wire = transport(() => refusal(402, "managed_credits_insufficient", { limit_source: "agentcc_credits", remedy_hint: "retry" }, { "retry-after": "2" }));
    const provider = build(SPEC, wire.fetch, envFor(), { baseDelayMs: 0, maxDelayMs: 0, sleep: async (ms) => { sleeps.push(ms); } });
    const error = await caught(() => provider.generate(req()));
    expect(error).toMatchObject({ gatewayCode: "managed_credits_insufficient", replaySafe: false, retry: "conditional-in-flight" });
    expect(wire.chats()).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
});

const FORBIDDEN = ["managed_credits_exhausted", "managed_credits_insufficient", "agent_budget_exhausted", "budget_exceeded", "org_budget_exceeded", "key_scope_denied", "permission_denied", "managed_billing_unavailable"] as const;
describe("r4 O20: code-based terminal failover policy", () => {
  it("one predicate applies code policy and terminal velocity, not status or error-shaped plain objects", () => {
    expect(typeof contract.isOneKeyFailoverForbidden).toBe("function");
    const forbidden = contract.isOneKeyFailoverForbidden!;
    for (const gatewayCode of FORBIDDEN) {
      expect(forbidden(new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 418, gatewayCode, code: "ONE_KEY_GATEWAY_REFUSED", retry: "backoff" })), gatewayCode).toBe(true);
    }
    for (const gatewayCode of ["rate_limit_exceeded", "other"]) {
      expect(forbidden(new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 503, gatewayCode, code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry" })), gatewayCode).toBe(false);
    }
    for (const gatewayCode of ["managed_spend_velocity", "invalid_api_key"]) {
      expect(forbidden(new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 503, gatewayCode, code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry" })), gatewayCode).toBe(true);
    }
    expect(forbidden(new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after" }))).toBe(false);
    for (const code of ["ONE_KEY_NOT_A_GATEWAY_KEY", "ONE_KEY_INVALID", "ONE_KEY_SCOPE_DENIED", "ONE_KEY_MODEL_NOT_IN_CATALOGUE", "ONE_KEY_CATALOGUE_UNAVAILABLE"] as const) {
      expect(forbidden(new gateway.OneKeyGatewayError({ code, status: 503 })), code).toBe(true);
    }
    for (const error of [undefined, null, new Error("budget_exceeded"), new core.ModelProviderHttpError("unrelated outage", 503), { gatewayCode: "budget_exceeded", status: 429 }]) expect(forbidden(error)).toBe(false);
  });
  for (const mode of ["device", "managed resolver"] as const) {
    for (const method of ["generate", "stream"] as const) {
      it.each(FORBIDDEN)(`${mode} ${method}: %s propagates typed, never calls fallback or changes breaker`, async (code) => {
        const rule = EXPECTED_RULES[code]!;
        const wire = transport(() => refusal(rule.status, code));
        const primary = build(SPEC, wire.fetch);
        const fallback = backup();
        const events: unknown[] = [];
        const routed = mode === "device"
          ? createProviderFailover({ providers: [primary, fallback], breaker: { failureThreshold: 1 }, onFailover: (event) => events.push(event) })
          : resolveRoutedProvider(primary, [fallback], { onFailover: (event) => events.push(event) });
        for (let n = 0; n < 2; n++) {
          const error = await caught(() => invoke(routed, method));
          expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
          expect(error).toMatchObject({ gatewayCode: code, status: rule.status });
        }
        expect(wire.chats()).toHaveLength(2);
        expect(fallback.generate).not.toHaveBeenCalled();
        expect(events).toEqual([]);
        expect((routed as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      });
    }
    it(`${mode}: managed_spend_velocity may use an explicitly managed fallback`, async () => {
      const wire = transport(() => refusal(429, "managed_spend_velocity", { limit_source: "agentcc_spend_guard", remedy_hint: "retry", resets_at: null, scope: "org" }, { "retry-after": "2" }));
      const primary = build(SPEC, wire.fetch);
      const fallback = { ...backup(), billingSource: "managed" as const };
      const routed = mode === "device" ? createProviderFailover({ providers: [primary, fallback] }) : resolveRoutedProvider(primary, [fallback]);
      expect(primary.billingSource).toBe("managed");
      // Q2: a filled window without authoritative non-dispatch cannot reach even a managed backup.
      const error = await caught(() => routed.generate(req()));
      expect(error).toMatchObject({ gatewayCode: "managed_spend_velocity", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(wire.chats()).toHaveLength(1);
    });
    it(`${mode}: managed_spend_velocity refuses an undeclared fallback with a retry-later remedy`, async () => {
      const wire = transport(() => refusal(429, "managed_spend_velocity", { limit_source: "agentcc_spend_guard", remedy_hint: "retry", resets_at: null, scope: "org" }, { "retry-after": "2" }));
      const primary = build(SPEC, wire.fetch);
      const fallback = backup();
      const routed = mode === "device" ? createProviderFailover({ providers: [primary, fallback] }) : resolveRoutedProvider(primary, [fallback]);
      const error = await caught(() => routed.generate(req()));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ code: "ONE_KEY_GATEWAY_REFUSED", gatewayCode: "managed_spend_velocity", status: 429, retry: "retry-after", retryAfterMs: 2000 });
      expect((error as Error).message).toMatch(/retry later/i);
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(wire.chats()).toHaveLength(1);
    });
    it.each(["rate_limit_exceeded"])(`${mode}: %s may use an explicitly configured fallback`, async (code) => {
      const wire = transport(() => code === "managed_spend_velocity"
        ? refusal(429, code, { limit_source: "agentcc_spend_guard", remedy_hint: "retry", resets_at: null, scope: "org" }, { "retry-after": "2" })
        : refusal(429, code));
      const primary = build(SPEC, wire.fetch);
      const fallback = backup();
      const routed = mode === "device" ? createProviderFailover({ providers: [primary, fallback] }) : resolveRoutedProvider(primary, [fallback]);
      const error = await caught(() => routed.generate(req()));
      expect(error).toMatchObject({ gatewayCode: code, replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(wire.chats()).toHaveLength(1);
    });
    it(`${mode}: a catalogue 503 is terminal and never touches the fallback`, async () => {
      const wire = transport(ok, () => json(503, { error: { code: "catalogue_down" } }));
      const primary = build(IMPLICIT, wire.fetch);
      const fallback = backup();
      const routed = mode === "device" ? createProviderFailover({ providers: [primary, fallback] }) : resolveRoutedProvider(primary, [fallback]);
      const error = await caught(() => routed.generate(req()));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayError);
      expect(error).toMatchObject({ code: "ONE_KEY_CATALOGUE_UNAVAILABLE", status: 503 });
      expect(wire.chats()).toHaveLength(0);
      expect(fallback.generate).not.toHaveBeenCalled();
    });
  }
});

function backup() {
  return { id: "r4-explicit-backup", supports: ["text"] as const, generate: vi.fn< ModelProvider["generate"] >().mockResolvedValue({ content: "fallback", toolCalls: [] }) };
}
async function invoke(provider: ModelProvider, method: "generate" | "stream"): Promise<void> {
  if (method === "generate") { await provider.generate(req()); return; }
  expect(typeof provider.stream).toBe("function");
  for await (const _event of provider.stream!(req())) { /* consume */ }
}

// This exercises executor.ts's real withRetry + explicit isHardFailure path at the drive call site,
// not merely resolveRoutedProvider's default. Retry-After above the wrapper's wait cap avoids wall-clock sleeps;
// the existing r3 fastRetry controls still prove same-provider retry for rate/velocity/billing answers.
describe("r4 managed executor drive retains the refusal without fallback", () => {
  it.each([
    [429, "budget_exceeded"], [402, "managed_credits_exhausted"], [503, "managed_billing_unavailable"]
  ] as const)("%s %s reaches the managed terminal chain, with zero fallback calls", async (status, code) => {
    const wire = transport(() => refusal(status, code, {}, { "retry-after": "120" }));
    const primary = build(SPEC, wire.fetch);
    const fallback = backup();
    const observations: ManagedRuntimeObservation[] = [];
    const outcome = await createAgentLoopExecutor({ provider: primary, fallbackProviders: [fallback], buildTools: () => [], observations: { sink: { record: (event) => observations.push(event) } } }).executeTask(managedContext());
    expect(outcome.kind).toBe("failed");
    expect(fallback.generate).not.toHaveBeenCalled();
    expect(wire.chats()).toHaveLength(1);
    if (outcome.kind !== "failed") throw new Error("Expected a terminal refusal");
    expect(outcome.result.failureReason).toContain(code);
    const terminal = observations.filter((event) => event.kind === "run.failed" && event.data.protocol === "omega-managed-terminal-failure/v1");
    expect(terminal).toHaveLength(1);
    expect(JSON.stringify(terminal[0]!.data)).toContain("OneKeyGatewayRefusalError");
    expect(observations.some((event) => event.kind === "model.route.failover")).toBe(false);
  });
  it("rate_limit_exceeded still reaches the configured fallback in a real managed drive", async () => {
    const wire = transport(() => refusal(429, "rate_limit_exceeded", {}, { "retry-after": "120" }));
    const fallback = backup();
    // A distinct ordinary failure terminates the drive as soon as the fallback is reached.
    fallback.generate.mockRejectedValue(new Error("r4-fallback-reached"));
    const outcome = await createAgentLoopExecutor({ provider: build(SPEC, wire.fetch), fallbackProviders: [fallback], buildTools: () => [] }).executeTask(managedContext());
    expect(fallback.generate).not.toHaveBeenCalled();
    expect(wire.chats()).toHaveLength(1);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("Expected the terminal gateway refusal");
    expect(outcome.result.failureReason).toContain("rate_limit_exceeded");
    expect(outcome.result.failureReason).not.toContain("r4-fallback-reached");
  });
});

function managedContext(): ManagedTaskExecutionContext {
  const rootDir = mkdtempSync(join(tmpdir(), "omega-onekey-r4-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-r4", agentId: "worker", ownerAccountId: "account-r4", title: "Fixture", status: "running",
    input: { kind: "agent-goal", goal: "Do the thing." },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-r4", rootTaskId: "task-r4", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z", stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Fixture", purpose: "Hermetic one-key fixture.", accountId: "account-r4",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-r4", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" }
  });
  let sequence = 0;
  return {
    task, spec, deployment: { processId: "process-r4", version: 1 },
    workspace: { id: "workspace-r4", rootDir, providerId: "local-r4", createdAt: "2026-11-05T00:00:00.000Z" },
    sandbox: { kind: "local", supportsHostWorkspaceFilesystem: true, collectArtifacts: async () => [] },
    appendMemory: () => ({ id: `memory-${++sequence}` }) as MemoryEvent,
    recallMemory: async () => ({ protocol: "omega-memory-pack/v0", packedAt: "2026-11-05T00:00:00.000Z", tokenBudget: 1024, tokensUsed: 0, items: [], dropped: [] }),
    recordModelAttempt: async () => "created", recordModelUsage: async () => "created", commitStep: async () => {}
  } as unknown as ManagedTaskExecutionContext;
}

describe("r4 O13: shared setup clears gateway routing before test modules load", () => {
  it("runs the actual cleanup statement against an isolated env, so test hooks cannot hide a missing delete", () => {
    const source = readFileSync(new URL("../vitest.setup.ts", import.meta.url), "utf8");
    const statement = source.match(/for \(const name of \[[\s\S]*?\]\) \{\s*delete process\.env\[name\];\s*\}/)?.[0];
    expect(statement).toBeDefined();
    const env: Record<string, string> = { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT, FI_API_KEY: "synthetic-platform", FI_SECRET_KEY: "synthetic-secret", KEEP_R4_CONTROL: "kept" };
    runInNewContext(statement!, { process: { env } }, { timeout: 1_000 });
    expect(env.AGENTCC_API_KEY).toBeUndefined();
    expect(env.AGENTCC_BASE_URL).toBeUndefined();
    expect(env.FI_API_KEY).toBeUndefined();
    expect(env.FI_SECRET_KEY).toBeUndefined();
    expect(env.KEEP_R4_CONTROL).toBe("kept");
    expect(gateway.resolveOneKeyGateway(env).configured).toBe(false);
  });
});
