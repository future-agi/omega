import { appendFileSync, chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import {
  brownoutReason,
  countSucceededCheckpoints,
  crossesPlanToMeteredFailover,
  decideTurnRecovery,
  durableTurnRunId,
  failoverChainEntryKey,
  failoverContextWindow,
  formatFailoverReceipt,
  formatFailoverRollbackReceipt,
  formatResumeReceipt,
  isModelFamilyFailure,
  isVendorBrownout,
  meteredFailoverPermission,
  modelSwitchCommand,
  paidRouteCardDetail,
  pickFailoverChainCandidate,
  pickFailoverProvider,
  parseProviderFailoverChain,
  remoteChatRouteBlockReason,
  isLocalChatProvider,
  localOnlyChatEnabled,
  chatRouteAddress,
  isLocalModelAddress,
  localOnlyModeOn,
  localOnlyProviderRefusal,
  localOnlyRefusesOption,
  optionAddress,
  askBeforeRepeat,
  outcomeUnknownLine,
  repeatNeedsApproval,
  ToolClaims,
  type TurnRecoveryInput
} from "./durable-turn.js";
import type { TuiModelOption } from "./tui/types.js";

const gemini: TuiModelOption = { vendor: "google", label: "Google (Gemini)", defaultModel: "gemini-2.5-flash", configured: true, via: "env" };
const anthropic: TuiModelOption = { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect", authMode: "apiKey" };
const anthropicOauth: TuiModelOption = { ...anthropic, authMode: "oauth" };
const customEnv: TuiModelOption = { vendor: "custom", label: "Custom", defaultModel: "custom-model", configured: true, via: "env" };
const openaiOff: TuiModelOption = { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false };
const ollama: TuiModelOption = { vendor: "ollama", label: "Ollama", defaultModel: "llama3.2", configured: true, via: "local" };

function input(over: Partial<TurnRecoveryInput> = {}): TurnRecoveryInput {
  return {
    error: new Error("429 too many requests"),
    aborted: false,
    budgetExhausted: false,
    visibleTrace: false,
    toolsStarted: 0,
    checkpointCount: 0,
    resumeReplaySafe: false,
    ...over
  };
}

describe("isVendorBrownout (W3-08)", () => {
  it("flags this-vendor-is-down failures that failing over could fix", () => {
    expect(isVendorBrownout(new Error("429 too many requests"))).toBe(true);
    expect(isVendorBrownout(Object.assign(new Error("provider failure"), { status: 429 }))).toBe(true);
    expect(isVendorBrownout(new Error("model overloaded"))).toBe(true);
    expect(isVendorBrownout(new Error("503 Service Unavailable"))).toBe(true);
    expect(isVendorBrownout(new Error("temporarily unavailable"))).toBe(true);
    expect(isVendorBrownout(new Error("gateway timeout"))).toBe(true);
  });
  it("does NOT flag purely local faults — switching vendor would not help", () => {
    expect(isVendorBrownout(new Error("fetch failed: ECONNRESET"))).toBe(false);
    expect(isVendorBrownout(new Error("getaddrinfo ENOTFOUND api.host"))).toBe(false);
    expect(isVendorBrownout(new Error("socket hang up EPIPE"))).toBe(false);
    expect(isVendorBrownout(new Error("401 Unauthorized: invalid api key"))).toBe(false);
  });
});

describe("isModelFamilyFailure", () => {
  it("recognizes provider model and tool-schema failures", () => {
    expect(isModelFamilyFailure(Object.assign(new Error("400 invalid tool schema"), { status: 400 }))).toBe(true);
    expect(isModelFamilyFailure(Object.assign(new Error("400 unknown field: tools"), { status: 400 }))).toBe(true);
    expect(isModelFamilyFailure(Object.assign(new Error("404 model not found"), { status: 404 }))).toBe(true);
    expect(isModelFamilyFailure(new Error("model not supported by this deployment"))).toBe(true);
  });

  it("does not classify a plain user bad request as a family failure", () => {
    expect(isModelFamilyFailure(new Error("400 invalid request: prompt is too long"))).toBe(false);
    expect(isModelFamilyFailure(new Error("400 invalid request field: city"))).toBe(false);
  });
});

describe("brownoutReason", () => {
  it("gives a plain-words cause for the failover receipt", () => {
    expect(brownoutReason(new Error("429 too many requests"))).toBe("rate limiting us");
    expect(brownoutReason(new Error("model overloaded"))).toBe("overloaded");
    expect(brownoutReason(new Error("service unavailable"))).toBe("unavailable");
    expect(brownoutReason(new Error("503 bad gateway"))).toBe("returning server errors");
    expect(brownoutReason(new Error("something odd"))).toBe("browning out");
  });
});

describe("pickFailoverProvider", () => {
  it("picks the next configured alternate that is not the current model or already tried", () => {
    const picked = pickFailoverProvider({ options: [gemini, anthropic, openaiOff], currentVendor: "google", tried: new Set() });
    expect(picked).toBe(anthropic);
  });
  it("skips unconfigured providers", () => {
    const picked = pickFailoverProvider({ options: [gemini, openaiOff], currentVendor: "google", tried: new Set() });
    expect(picked).toBeUndefined();
  });
  it("accepts configured env providers without stored auth metadata", () => {
    const picked = pickFailoverProvider({ options: [gemini, customEnv], currentVendor: "google", tried: new Set() });
    expect(picked).toBe(customEnv);
  });
  it("skips configured OAuth profiles whose stored token has not been validated", () => {
    const picked = pickFailoverProvider({ options: [gemini, anthropicOauth], currentVendor: "google", tried: new Set() });
    expect(picked).toBeUndefined();
  });
  it("does not mistake another endpoint or model from the active vendor for cross-vendor failover", () => {
    const alternateGoogleModel: TuiModelOption = {
      ...gemini,
      defaultModel: "gemini-2.5-pro",
    };
    const picked = pickFailoverProvider({
      options: [alternateGoogleModel, anthropic],
      currentVendor: "GOOGLE",
      tried: new Set(),
    });
    expect(picked).toBe(anthropic);
  });
  it("skips vendors already tried this turn (no ping-pong)", () => {
    const picked = pickFailoverProvider({ options: [gemini, anthropic], currentVendor: "google", tried: new Set(["ANTHROPIC"]) });
    expect(picked).toBeUndefined();
  });
  it("returns undefined when the only configured provider is the current one", () => {
    expect(pickFailoverProvider({ options: [gemini], currentVendor: "google", tried: new Set() })).toBeUndefined();
  });
  it("allows a different vendor even when it serves the same model id", () => {
    const sameModelOnAnthropic: TuiModelOption = {
      ...anthropic,
      defaultModel: gemini.defaultModel,
    };
    expect(pickFailoverProvider({
      options: [gemini, sameModelOnAnthropic],
      currentVendor: "google",
      tried: new Set(),
    })).toBe(sameModelOnAnthropic);
  });
  it("skips a target whose context window cannot hold the current prompt", () => {
    expect(failoverContextWindow(anthropic)).toBe(200_000);
    expect(pickFailoverProvider({
      options: [gemini, anthropic],
      currentVendor: "google",
      tried: new Set(),
      currentContextTokens: 200_001,
    })).toBeUndefined();
  });
  it("continues to a larger-window target after skipping a smaller one", () => {
    const openai: TuiModelOption = {
      vendor: "openai",
      label: "OpenAI",
      defaultModel: "gpt-5.5",
      configured: true,
      via: "env",
    };
    expect(pickFailoverProvider({
      options: [anthropic, openai],
      currentVendor: "google",
      tried: new Set(),
      currentContextTokens: 250_000,
    })).toBe(openai);
  });
});

describe("privacy-gated provider failover", () => {
  it("does not move a local session to a remote vendor unless explicitly allowed", () => {
    expect(pickFailoverProvider({
      options: [ollama, anthropic],
      currentVendor: "ollama",
      currentOption: ollama,
      tried: new Set(),
      env: {},
    })).toBeUndefined();
    expect(pickFailoverProvider({
      options: [ollama, anthropic],
      currentVendor: "ollama",
      currentOption: ollama,
      tried: new Set(),
      env: { OMEGA_ALLOW_REMOTE_FAILOVER: "1" },
    })).toBe(anthropic);
  });
  it("keeps failover local under OMEGA_OFFLINE, blocks remote routes under OMEGA_LOCAL_ONLY, and preserves managed provider policy", () => {
    expect(localOnlyChatEnabled({ OMEGA_OFFLINE: "1" })).toBe(true);
    expect(remoteChatRouteBlockReason({ option: anthropic, env: { OMEGA_OFFLINE: "1" } })).toBeUndefined();
    expect(remoteChatRouteBlockReason({ option: anthropic, env: { OMEGA_LOCAL_ONLY: "1" } })).toContain("Remote chat is disabled");
    expect(remoteChatRouteBlockReason({ option: ollama, env: { OMEGA_LOCAL_ONLY: "1" } })).toBeUndefined();
    expect(pickFailoverProvider({
      options: [ollama, anthropic],
      currentVendor: "ollama",
      currentOption: ollama,
      tried: new Set(),
      env: { OMEGA_OFFLINE: "1", OMEGA_ALLOW_REMOTE_FAILOVER: "1" },
      isProviderAllowed: () => false,
    })).toBeUndefined();
  });
});

describe("a local model", () => {
  const keyed = (vendor: string): TuiModelOption => ({ ...ollama, vendor, via: "env" });
  const isHeld = (option: TuiModelOption, env: NodeJS.ProcessEnv = {}) =>
    pickFailoverProvider({ options: [option, anthropic], currentVendor: option.vendor, currentOption: option, tried: new Set(), env }) === undefined;

  it("is known by its provider, with a key variable and without one", () => {
    for (const option of [ollama, { ...ollama, vendor: "lmstudio" }, keyed("ollama"), keyed("lmstudio")]) {
      expect(isLocalChatProvider(option, {})).toBe(true);
      expect(isHeld(option)).toBe(true);
      expect(remoteChatRouteBlockReason({ option, env: { OMEGA_LOCAL_ONLY: "1" } })).toBeUndefined();
    }
  });

  it("is none on another computer with a key, and none that a program of a company's asks", () => {
    const env = { OLLAMA_HOST: "https://ollama.example.test" };
    expect(isLocalChatProvider(keyed("ollama"), env)).toBe(false);
    expect(remoteChatRouteBlockReason({ option: keyed("ollama"), env: { ...env, OMEGA_LOCAL_ONLY: "1" } })).toContain("Remote chat is disabled");
    expect(isLocalChatProvider({ ...ollama, vendor: "claude-code", credential: "local-cli" }, {})).toBe(false);
    expect(isLocalChatProvider(gemini, {})).toBe(false);
  });
});

describe("parseProviderFailoverChain", () => {
  it("parses ordered provider:model pairs, keeping slashes and colons in the model half", () => {
    expect(parseProviderFailoverChain("openrouter:openai/gpt-5.5, openrouter:qwen/qwen3-coder")).toEqual({
      ok: true,
      entries: [
        { vendor: "openrouter", model: "openai/gpt-5.5" },
        { vendor: "openrouter", model: "qwen/qwen3-coder" },
      ],
    });
    expect(parseProviderFailoverChain("ollama:llama3:70b")).toEqual({
      ok: true,
      entries: [{ vendor: "ollama", model: "llama3:70b" }],
    });
  });
  it("treats an unset or blank value as an empty chain (registry-only behavior)", () => {
    expect(parseProviderFailoverChain(undefined)).toEqual({ ok: true, entries: [] });
    expect(parseProviderFailoverChain("   ")).toEqual({ ok: true, entries: [] });
  });
  it("rejects the whole chain on any malformed segment (fail fast, never a partial chain)", () => {
    expect(parseProviderFailoverChain("openrouter").ok).toBe(false);
    expect(parseProviderFailoverChain("openrouter:openai/gpt-5.5,").ok).toBe(false);
    expect(parseProviderFailoverChain("openrouter:").ok).toBe(false);
    expect(parseProviderFailoverChain(":gpt-5.5").ok).toBe(false);
    expect(parseProviderFailoverChain("OPENROUTER:openai/gpt-5.5")).toEqual({
      ok: true,
      entries: [{ vendor: "openrouter", model: "openai/gpt-5.5" }],
    });
  });
});

describe("pickFailoverChainCandidate", () => {
  const openrouter: TuiModelOption = { vendor: "openrouter", label: "OpenRouter", defaultModel: "openai/gpt-4o-mini", configured: true, via: "env" };
  const chain = [
    { vendor: "openrouter", model: "openai/gpt-5.5" },
    { vendor: "openrouter", model: "qwen/qwen3-coder" },
  ];

  it("walks the chain in declared order, pinning each entry's model", () => {
    const picked = pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openai",
      currentModel: "gpt-5.6-terra",
      tried: new Set(),
    });
    expect(picked).toEqual({ vendor: "openrouter", model: "openai/gpt-5.5" });
  });
  it("advances to the next entry when the first was tried — same vendor, different model is allowed", () => {
    const picked = pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openrouter",
      currentModel: "openai/gpt-5.5",
      tried: new Set([failoverChainEntryKey(chain[0]!)]),
    });
    expect(picked).toEqual({ vendor: "openrouter", model: "qwen/qwen3-coder" });
  });
  it("skips the exact live route, per-turn vendor tries of OTHER vendors, and quarantines", () => {
    expect(pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openrouter",
      currentModel: "openai/gpt-5.5",
      tried: new Set(),
    })).toEqual({ vendor: "openrouter", model: "qwen/qwen3-coder" });
    expect(pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openai",
      currentModel: "gpt-5.6-terra",
      tried: new Set(["openrouter"]),
    })).toBeUndefined();
    expect(pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openai",
      currentModel: "gpt-5.6-terra",
      tried: new Set(),
      quarantined: new Set(["openrouter"]),
    })).toBeUndefined();
  });
  it("requires the entry's vendor to be a configured env/apiKey registry provider", () => {
    const off: TuiModelOption = { ...openrouter, configured: false, via: "none" };
    const oauth: TuiModelOption = { ...openrouter, via: "connect", authMode: "oauth" };
    expect(pickFailoverChainCandidate({ chain, options: [off], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
    expect(pickFailoverChainCandidate({ chain, options: [oauth], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
    expect(pickFailoverChainCandidate({ chain, options: [], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
  });
  it("returns undefined for an empty chain so the caller keeps the registry pick", () => {
    expect(pickFailoverChainCandidate({ chain: [], options: [openrouter], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
  });
  it("skips a chain model whose window cannot hold the current prompt", () => {
    expect(pickFailoverChainCandidate({
      chain: [{ vendor: "openrouter", model: "claude-opus-4-8" }],
      options: [openrouter],
      currentVendor: "google",
      currentModel: "gemini-2.5-flash",
      currentContextTokens: 200_001,
      tried: new Set(),
    })).toBeUndefined();
  });
});

describe("crossesPlanToMeteredFailover", () => {
  it("requires consent when a subscription route would switch to an env/API-key route", () => {
    expect(crossesPlanToMeteredFailover({ sourceBilling: "plan", target: gemini })).toBe(true);
    expect(crossesPlanToMeteredFailover({ sourceBilling: "plan", target: anthropic })).toBe(true);
  });

  it("does not gate metered-to-metered or subscription-only failover", () => {
    expect(crossesPlanToMeteredFailover({ sourceBilling: undefined, target: gemini })).toBe(false);
    expect(crossesPlanToMeteredFailover({ sourceBilling: "plan", target: anthropicOauth })).toBe(false);
  });
});

describe("meteredFailoverPermission", () => {
  it("asks interactively but denies headless crossings without explicit opt-in", () => {
    expect(meteredFailoverPermission({ crossesBillingBoundary: true, explicitOptIn: false, headless: false, canAsk: true })).toBe("ask");
    expect(meteredFailoverPermission({ crossesBillingBoundary: true, explicitOptIn: false, headless: true, canAsk: false })).toBe("deny");
  });

  it("allows an explicit opt-in and leaves same-billing recovery unchanged", () => {
    expect(meteredFailoverPermission({ crossesBillingBoundary: true, explicitOptIn: true, headless: true, canAsk: false })).toBe("allow");
    expect(meteredFailoverPermission({ crossesBillingBoundary: false, explicitOptIn: false, headless: true, canAsk: false })).toBe("allow");
  });
});

describe("decideTurnRecovery", () => {
  it("fails (rethrows) an aborted, exhausted, or fatal turn", () => {
    expect(decideTurnRecovery(input({ aborted: true }))).toEqual({ kind: "fail" });
    expect(decideTurnRecovery(input({ budgetExhausted: true }))).toEqual({ kind: "fail" });
    expect(decideTurnRecovery(input({ error: new Error("401 invalid api key") }))).toEqual({ kind: "fail" });
  });

  it("fails when visible narration already streamed — a re-run would duplicate it (no core narration replay)", () => {
    expect(decideTurnRecovery(input({ visibleTrace: true, failoverProvider: anthropic }))).toEqual({ kind: "fail" });
  });

  it("resumes past the W1-02 line when a real checkpoint exists and replay is vouched safe", () => {
    expect(decideTurnRecovery(input({ resumeReplaySafe: true, checkpointCount: 2, toolsStarted: 3 })))
      .toEqual({ kind: "resume", keptResults: 2 });
  });

  it("keeps the W1-02 floor: a started-but-unsucceeded tool with no safe checkpoint fails", () => {
    expect(decideTurnRecovery(input({ toolsStarted: 1, checkpointCount: 0 }))).toEqual({ kind: "fail" });
    // Even a checkpoint stays inert while the caller cannot vouch safe replay (the live default).
    expect(decideTurnRecovery(input({ toolsStarted: 1, checkpointCount: 2, resumeReplaySafe: false }))).toEqual({ kind: "fail" });
  });

  it("fails over in the clean window on a brownout with a configured alternate", () => {
    expect(decideTurnRecovery(input({ failoverProvider: anthropic })))
      .toEqual({ kind: "failover", provider: anthropic, reason: "rate limiting us" });
  });

  it("fails over a model-family rejection and names its cause", () => {
    expect(decideTurnRecovery(input({
      error: Object.assign(new Error("400 invalid tool schema"), { status: 400 }),
      failoverProvider: anthropic,
    }))).toEqual({ kind: "failover", provider: anthropic, reason: "tool schema rejected" });
    expect(decideTurnRecovery(input({
      error: Object.assign(new Error("404 model not found"), { status: 404 }),
      failoverProvider: anthropic,
    }))).toEqual({ kind: "failover", provider: anthropic, reason: "model unavailable" });
  });

  it("does not fail over a plain user bad request", () => {
    expect(decideTurnRecovery(input({
      error: new Error("400 invalid request: prompt is too long"),
      failoverProvider: anthropic,
      isTransient: () => true,
    }))).toEqual({ kind: "rerequest" });
  });

  it("re-requests the same provider on a brownout with no configured alternate", () => {
    expect(decideTurnRecovery(input())).toEqual({ kind: "rerequest" });
  });

  it("never re-requests a model the account cannot use; another vendor is the only recovery", () => {
    const error = new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}');
    // The full-screen chat treats any brownout (a 503 included) as failover-eligible.
    expect(decideTurnRecovery(input({ error, isTransient: isVendorBrownout }))).toEqual({ kind: "fail" });
    expect(decideTurnRecovery(input({ error, isTransient: isVendorBrownout, failoverProvider: anthropic })).kind).toBe("failover");
    expect(decideTurnRecovery(input({ error }))).toEqual({ kind: "fail" });
  });

  it("re-requests when a proxy's whole credential pool is cooling down (auth_unavailable alone)", () => {
    const error = new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: no auth available","type":"server_error"}}');
    expect(decideTurnRecovery(input({ error }))).toEqual({ kind: "rerequest" });
    expect(decideTurnRecovery(input({ error, isTransient: isVendorBrownout }))).toEqual({ kind: "rerequest" });
  });

  it("re-requests (does NOT fail over) on a local network fault even with an alternate configured", () => {
    expect(decideTurnRecovery(input({ error: new Error("fetch failed: ECONNRESET"), failoverProvider: anthropic })))
      .toEqual({ kind: "rerequest" });
  });

  it("does not resume when the checkpoint is empty even with replay vouched safe", () => {
    expect(decideTurnRecovery(input({ resumeReplaySafe: true, checkpointCount: 0, failoverProvider: anthropic })))
      .toEqual({ kind: "failover", provider: anthropic, reason: "rate limiting us" });
  });
});

describe("durableTurnRunId", () => {
  it("is stable for a given session + turn (identical across retries and re-submits)", () => {
    expect(durableTurnRunId({ sessionId: "chat-ab12", turn: 3 })).toBe("chat-turn-chat-ab12-3");
    expect(durableTurnRunId({ sessionId: "chat-ab12", turn: 3 })).toBe(durableTurnRunId({ sessionId: "chat-ab12", turn: 3 }));
  });
  it("falls back to a stable stem for a blank session id", () => {
    expect(durableTurnRunId({ sessionId: "  ", turn: 0 })).toBe("chat-turn-chat-0");
  });
});

describe("countSucceededCheckpoints", () => {
  it("counts only succeeded tool steps for the run id against the real durable journal store", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const runId = durableTurnRunId({ sessionId: "sess", turn: 4 });
    await store.save({ taskId: runId, epochId: "runtime", stepId: "call_0", idempotencyKey: `${runId}/runtime/call_0`, stepKind: "activity", status: "succeeded", result: { ok: true } });
    await store.save({ taskId: runId, epochId: "runtime", stepId: "call_1", idempotencyKey: `${runId}/runtime/call_1`, stepKind: "activity", status: "succeeded", result: 42 });
    await store.save({ taskId: runId, epochId: "runtime", stepId: "call_2", idempotencyKey: `${runId}/runtime/call_2`, stepKind: "activity", status: "started" });
    // A different run id must not leak in.
    await store.save({ taskId: "chat-turn-other-1", epochId: "runtime", stepId: "call_0", idempotencyKey: "chat-turn-other-1/runtime/call_0", stepKind: "activity", status: "succeeded", result: 1 });
    expect(await countSucceededCheckpoints(store, runId)).toBe(2);
  });
  it("is zero for a run id with no journaled steps", async () => {
    expect(await countSucceededCheckpoints(new InMemoryOmegaDurableTaskJournalStore(), "chat-turn-empty-0")).toBe(0);
  });
});

describe("receipts", () => {
  it("names the outgoing model, the honest cause, and the provider switched to", () => {
    expect(formatFailoverReceipt({ from: "gemini-2.5-flash", to: "Anthropic (Claude)", reason: "rate limiting us" }))
      .toBe("⇄ failover — gemini-2.5-flash was rate limiting us; switched to Anthropic (Claude), re-running this turn");
  });
  it("says the chat stays on a paid route, and what to type to go back", () => {
    const switchBack = modelSwitchCommand("openai", "gpt-5.4");
    expect(switchBack).toBe("/model openai gpt-5.4");
    expect(formatFailoverReceipt({ from: "gpt-5.4", to: "OpenRouter", reason: "at its limit", switchBack }))
      .toBe("⇄ failover — gpt-5.4 was at its limit; switched to OpenRouter, re-running this turn · every later message also goes to OpenRouter, which may charge for it; type /model openai gpt-5.4 to go back to the subscription");
    const detail = paidRouteCardDetail("OpenRouter", switchBack);
    expect(detail).toContain("this message and every later one in this chat go to OpenRouter");
    expect(detail).toContain("until you type /model openai gpt-5.4 to go back to the subscription");
  });
  it("names a smaller target context window so the switch is explicit", () => {
    expect(formatFailoverReceipt({
      from: "gemini-2.5-flash",
      to: "Anthropic (Claude)",
      reason: "rate limiting us",
      targetContextWindow: 200_000,
      currentContextWindow: 1_048_576,
    })).toContain("switched to Anthropic (Claude) (200k context window)");
  });
  it("reports a failed alternate as a rollback instead of a committed switch", () => {
    expect(formatFailoverRollbackReceipt({ target: "OpenRouter", restored: "gpt-5.6-terra" }))
      .toBe("⇄ automatic failover to OpenRouter did not complete; restored gpt-5.6-terra");
  });
  it("reports the kept tool-result count with correct pluralization", () => {
    expect(formatResumeReceipt(1)).toBe("↺ resumed from checkpoint — kept 1 tool result; continuing this turn");
    expect(formatResumeReceipt(3)).toBe("↺ resumed from checkpoint — kept 3 tool results; continuing this turn");
  });
});

describe("the providers an administrator allows, for automatic failover", () => {
  // No OMEGA_OFFLINE and no local-only mode here: either would refuse the target for another reason and hide this rule.
  const pick = (isProviderAllowed?: (vendor: string) => boolean) => pickFailoverProvider({
    options: [gemini, anthropic, customEnv], currentVendor: "google", currentOption: gemini, tried: new Set(), env: {},
    ...(isProviderAllowed === undefined ? {} : { isProviderAllowed }),
  });
  const chain = (isProviderAllowed: (vendor: string) => boolean) => pickFailoverChainCandidate({
    chain: [{ vendor: "anthropic", model: "claude-opus-4-8" }, { vendor: "custom", model: "custom-model" }],
    options: [gemini, anthropic, customEnv], currentVendor: "google", currentModel: gemini.defaultModel, currentOption: gemini,
    tried: new Set(), env: {}, isProviderAllowed,
  });

  it("leaves out a provider that is not on the list, and takes the next one that is", () => {
    expect(pick()).toBe(anthropic);
    expect(pick(() => true)).toBe(anthropic);
    expect(pick((vendor) => vendor !== "anthropic")).toBe(customEnv);
    expect(pick(() => false)).toBeUndefined();
  });

  it("holds for a named failover chain too", () => {
    expect(chain(() => true)?.vendor).toBe("anthropic");
    expect(chain((vendor) => vendor !== "anthropic")?.vendor).toBe("custom");
    expect(chain(() => false)).toBeUndefined();
  });
});

describe("local-only mode judges a route by its address", () => {
  const openai: TuiModelOption = { ...openaiOff, configured: true, via: "env" };
  const on = { OMEGA_LOCAL_ONLY: "1" };

  it("is on for every value but 0, false, no and off", () => {
    for (const value of ["1", "true", "yes", "on", " enabled "]) expect(localOnlyModeOn({ OMEGA_LOCAL_ONLY: value })).toBe(true);
    for (const value of ["", " ", "0", "false", "No", "OFF"]) expect(localOnlyModeOn({ OMEGA_LOCAL_ONLY: value })).toBe(false);
    expect(localOnlyModeOn({})).toBe(false);
  });

  it("knows this computer and a private network by the host, not by a part of the text", () => {
    for (const address of ["http://127.0.0.1:8080/v1", "http://localhost:1234", "http://[::1]:11434/v1", "http://[::ffff:127.0.0.1]:80", "http://box.local/v1", "https://10.1.2.3/v1", "http://192.168.1.5:8000", "http://172.31.0.1"])
      expect(isLocalModelAddress(address), address).toBe(true);
    // The first addresses behind 172.16.0.0/12 and 10.0.0.0/8, put together here: no public address may stand in the tree.
    const besidePrivate = [[172, 32, 0, 1], [11, 0, 0, 1]].map((parts) => `http://${parts.join(".")}`);
    for (const address of ["https://api.openai.com/v1", "https://localhost.example.com/v1", "https://127.0.0.1.example.com", "https://example.com/?host=127.0.0.1", "https://localhost@example.com/v1", "http://203.0.113.10", ...besidePrivate, "http://[2001:db8::1]/v1", "not an address", ""])
      expect(isLocalModelAddress(address), address).toBe(false);
  });

  it("lets a keyed provider through at a server of one's own, and only there", () => {
    const own = { ...on, OPENAI_BASE_URL: "http://127.0.0.1:8080/v1" };
    expect(optionAddress(openai, own)).toBe("http://127.0.0.1:8080/v1");
    expect(localOnlyRefusesOption(openai, own)).toBe(false);
    expect(localOnlyRefusesOption(openai, on)).toBe(true);
    expect(localOnlyRefusesOption(openai, { ...on, OPENAI_BASE_URL: "https://proxy.example.com/v1" })).toBe(true);
    expect(localOnlyRefusesOption(anthropic, { ...on, ANTHROPIC_BASE_URL: "http://localhost:4000" })).toBe(false);
    expect(localOnlyRefusesOption(openai, { OPENAI_BASE_URL: "https://proxy.example.com/v1" })).toBe(false);
  });

  it("refuses a sign-in, which goes to its provider whatever address is set", () => {
    const env = { ...on, OPENAI_BASE_URL: "http://127.0.0.1:8080/v1" };
    const signedIn: TuiModelOption = { ...openai, via: "connect", authMode: "oauth" };
    expect(localOnlyRefusesOption(signedIn, env)).toBe(true);
    expect(localOnlyRefusesOption(signedIn, { ...env, OPENAI_API_KEY: "a-key" })).toBe(false); // the key is used, at that address
    expect(chatRouteAddress("openai-chatgpt", "apiKey", env)).toBeUndefined();
  });

  it("refuses a local server's name when a variable puts it on another computer", () => {
    expect(localOnlyRefusesOption(ollama, on)).toBe(false);
    expect(localOnlyRefusesOption(ollama, { ...on, OLLAMA_HOST: "https://models.example.com" })).toBe(true);
    expect(localOnlyRefusesOption({ ...ollama, vendor: "lmstudio" }, on)).toBe(false);
  });

  it("fails over to a keyed provider only when that one stays here", () => {
    const pick = (env: NodeJS.ProcessEnv) => pickFailoverProvider({ options: [ollama, anthropic, openai], currentVendor: "ollama", currentOption: ollama, tried: new Set(), env });
    expect(pick(on)).toBeUndefined();
    expect(pick({ ...on, OMEGA_ALLOW_REMOTE_FAILOVER: "1" })).toBeUndefined();
    expect(pick({ ...on, OPENAI_BASE_URL: "http://127.0.0.1:8080/v1" })).toBe(openai);
  });

  it("asks a bound provider by the name it was found under when it holds no key", () => {
    const provider = { id: "some-model" } as Parameters<typeof localOnlyProviderRefusal>[0];
    expect(localOnlyProviderRefusal(provider, "ollama", on)).toBeUndefined();
    expect(localOnlyProviderRefusal(provider, "openai", on)).toContain("Remote chat is disabled");
    expect(localOnlyProviderRefusal(provider, "a-name-nobody-knows", on)).toContain("Remote chat is disabled");
    expect(localOnlyProviderRefusal(provider, "openai", {})).toBeUndefined();
    expect(localOnlyProviderRefusal({ id: "echo" } as typeof provider, "echo", on)).toBeUndefined();
  });
});

describe("ToolClaims", () => {
  let folder: string;
  beforeEach(() => { folder = mkdtempSync(path.join(tmpdir(), "omega-claims-")); });
  afterEach(() => { chmodSync(folder, 0o700); rmSync(folder, { recursive: true, force: true }); });

  const call = (command: string, id = "call_0") => ({ id, name: "shell", arguments: { command } });
  /** Each one is a process of its own when `isGone` says that the one before it has ended. */
  const open = (more: Partial<ConstructorParameters<typeof ToolClaims>[0]> = {}) =>
    new ToolClaims({ folder: () => folder, session: () => "s", changes: (tool) => tool !== "read_file", describe: ({ arguments: args }) => String((args as { command?: string }).command), isGone: () => true, ...more });
  const files = () => readdirSync(folder);

  it("writes a call down before it runs, for its owner only, and forgets the file when the turn has ended", async () => {
    const claims = open();
    await claims.begin(call("npm publish"), 1);
    const [file] = files();
    const row = JSON.parse(readFileSync(path.join(folder, file!), "utf8")) as { begin: Record<string, unknown> };
    expect(row.begin).toMatchObject({ session: "s", turn: 1, callId: "call_0", tool: "shell", what: "npm publish" });
    claims.settle(call("npm publish"));
    claims.endTurn(1, { processEnds: false, personRead: true });
    expect(files()).toEqual([]);
  });

  it("leaves out what only reads", async () => {
    const claims = open();
    await claims.begin({ id: "c", name: "read_file", arguments: { path: "a" } }, 1);
    expect([claims.open(), files()]).toEqual([[], []]);
  });

  it("tells two calls apart that a provider gave the same id, one after the other", async () => {
    const claims = open();
    await claims.begin(call("one"), 1);
    claims.settle(call("one"));
    await claims.begin(call("two"), 1); // call_0 again
    expect(claims.open().map(({ what }) => what)).toEqual(["two"]);
    expect(open().look().map(({ what }) => what)).toEqual(["two"]);
  });

  it("finds what a process left open, once, also behind a line that the crash cut off", async () => {
    const claims = open();
    await claims.begin(call("npm publish"), 3);
    appendFileSync(path.join(folder, files()[0]!), '{"end":"');
    const next = open();
    const [left] = next.look();
    expect(left).toMatchObject({ tool: "shell", what: "npm publish", turn: 3 });
    expect(next.look()).toEqual([]);
    expect(outcomeUnknownLine(left!, true)).toContain("Outcome unknown, not run again: shell (npm publish)");
    expect(next.noteForModel()).toContain("- shell: npm publish");
    expect(next.noteForModel()).toBeUndefined();
  });

  it("does not take the call of a window that is still at it", async () => {
    await open().begin(call("npm publish"), 1);
    expect(open({ isGone: () => false }).look()).toEqual([]);
  });

  it("keeps on saying it until a person has read it, and asks until they have answered", async () => {
    await open().begin(call("npm publish"), 1);
    await open().begin(call("git push"), 1);
    const unattended = open();
    unattended.look();
    unattended.noteForModel();
    unattended.endTurn(1, { processEnds: false, personRead: false });
    const person = open();
    expect(person.look()).toHaveLength(2);
    person.noteForModel();
    person.endTurn(1, { processEnds: false, personRead: true });
    const later = open();
    expect([later.look(), later.noteForModel()]).toEqual([[], undefined]); // it was read
    const claim = later.unknownFor("shell", { command: "npm publish" });
    expect(claim).toBeDefined(); // nobody has said yet that it may run again
    later.runAgain(claim!);
    const last = open();
    last.look();
    expect(last.unknownFor("shell", { command: "npm publish" })).toBeUndefined();
    expect(last.unknownFor("shell", { command: "git push" })).toBeDefined();
  });

  it("asks about each of two calls that one process left open", async () => {
    const claims = open();
    await claims.begin(call("one", "a"), 1);
    await claims.begin(call("two", "b"), 1);
    const next = open();
    next.look();
    next.runAgain(next.unknownFor("shell", { command: "one" })!);
    const later = open();
    expect(later.look().map(({ what }) => what)).toEqual(["two"]);
  });

  it("leaves open what runs while the process ends, not what a person stopped", async () => {
    const claims = open();
    await claims.begin(call("one"), 1);
    claims.endTurn(1, { processEnds: true, personRead: true });
    expect(open().look()).toHaveLength(1);
    claims.endTurn(1, { processEnds: false, personRead: true });
    expect(files()).toEqual([]);
  });

  it("is not closed by the late end of a turn before it", async () => {
    const claims = open();
    await claims.begin(call("two"), 2);
    claims.endTurn(1, { processEnds: false, personRead: true });
    expect(claims.open()).toHaveLength(1);
    expect(files()).toHaveLength(1);
  });

  it("says once that it cannot be written, and lets the tool run", async () => {
    let said = 0;
    const claims = open({ folder: () => path.join(folder, "\0"), sayNotKept: () => { said += 1; } });
    await claims.begin(call("one"), 1);
    await claims.begin(call("two"), 1);
    expect(said).toBe(1);
    expect(claims.isKept()).toBe(false);
  });

  it("asks before the same call, whatever its arguments' order, and before no other", async () => {
    const both = { id: "c", name: "shell", arguments: { command: "npm publish", cwd: "a" } };
    await open().begin(both, 1);
    const claims = open();
    claims.look();
    const asked: string[] = [];
    let answer = false;
    const gate = askBeforeRepeat(claims, async () => ({ approved: true }), async ({ command }) => { asked.push(command); return answer; });
    const again = { toolName: "shell", arguments: { cwd: "a", command: "npm publish", callId: "other" } };
    const needs = repeatNeedsApproval<undefined>(claims, () => undefined);
    expect(needs(undefined, { ...both, arguments: again.arguments })).toBeDefined();
    expect(needs(undefined, call("ls"))).toBeUndefined();
    expect(await gate({ toolName: "shell", arguments: { command: "ls" } })).toEqual({ approved: true });
    expect(asked).toEqual([]);
    expect(await gate(again)).toMatchObject({ approved: false, reason: expect.stringContaining("Outcome unknown, not run again") });
    answer = true;
    expect(await gate(again)).toEqual({ approved: true });
    expect(await gate(again)).toEqual({ approved: true }); // the yes was for this call; from now on it is one like any other
    expect(asked).toHaveLength(2);
    expect(files()).toEqual([]);
  });

  it("does not do again after an outage what the turn did before it, until something new has run", async () => {
    const claims = open();
    claims.beginTurn();
    for (const command of ["npm test", "git push"]) { await claims.begin(call(command), 1); claims.settle(call(command)); }
    const gate = askBeforeRepeat(claims, async () => ({ approved: true }), async () => true);
    const run = async (command: string) => (await gate({ toolName: "shell", arguments: { command } })).approved;
    expect(await run("npm test")).toBe(true); // no outage: a repeat is the model's own choice
    claims.resume();
    expect([await run("npm test"), await run("git push")]).toEqual([false, false]);
    await claims.begin(call("sed -i s/a/b/ x"), 1);
    expect(await run("npm test")).toBe(true); // something changed, so testing again makes sense
    claims.beginTurn();
    expect(await run("git push")).toBe(true);
  });
});
