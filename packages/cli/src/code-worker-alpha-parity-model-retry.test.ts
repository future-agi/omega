import { describe, expect, it } from "vitest";
import {
  OMEGA_MODEL_RETRY_PROTOCOL,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type Sandbox,
  type SandboxCommandResult
} from "@omega/core";
import {
  CodeWorkerChatRuntimeError,
  isExplicitCodeWorkerProviderOverload,
  isSafeCodeWorkerTransportFailure,
  runCodeWorkerChatRuntime
} from "./code-worker-chat-runtime.js";

const alphaAgent: AgentSpec = {
  id: "omega-code-worker",
  name: "Omega Code Worker",
  instructions: "Complete the assigned task.",
  model: "retry-provider",
  tools: []
};
describe("code worker alpha parity model retry", () => {
  it("recognizes only transient overload errors for the additional replay-safe path", () => {
    expect(isExplicitCodeWorkerProviderOverload(
      new Error("Our servers are currently overloaded. Please try again later.")
    )).toBe(true);
    expect(isExplicitCodeWorkerProviderOverload(
      new Error("401 Unauthorized: invalid API key; provider overloaded")
    )).toBe(false);
  });

  it("recognizes only replay-safe Codex request transport failures", () => {
    expect(isSafeCodeWorkerTransportFailure(codexTlsRequestFailure({ replaySafe: true }))).toBe(true);
    expect(isSafeCodeWorkerTransportFailure(codexTlsRequestFailure({ replaySafe: false }))).toBe(false);
    expect(isSafeCodeWorkerTransportFailure(Object.assign(
      codexTlsRequestFailure({ replaySafe: true }),
      { phase: "stream" }
    ))).toBe(false);
    expect(isSafeCodeWorkerTransportFailure(Object.assign(
      new Error("outer stream wrapper", { cause: codexTlsRequestFailure({ replaySafe: true }) }),
      { phase: "stream", retryable: false }
    ))).toBe(false);
    expect(isSafeCodeWorkerTransportFailure(Object.assign(
      new Error("aborted", { cause: codexTlsRequestFailure({ replaySafe: true }) }),
      { name: "AbortError", code: "ABORT_ERR" }
    ))).toBe(false);
  });

  it("recovers from fetch failed in the same alpha-parity controller run", async () => {
    const provider = new FetchFailedThenCompleteProvider();
    const sandbox = new RetrySandbox();

    const result = await runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: alphaAgent,
      sandboxFactory: () => sandbox,
      sandboxKind: "local"
    });

    expect(result.output.content).toBe("Completed after the transient provider failure.");
    expect(result.agentTaskResult).toBeUndefined();
    expect(result.alphaParityCompositionReference?.profileId).toBe("alpha-parity-v1");
    expect(result.traceEvents.filter((event) => event.kind === "run.started")).toHaveLength(1);
    expect(provider.rootRequests).toBe(2);
    expect(provider.verifierRequests).toBe(1);
    expect(sandbox.verificationAttempts).toBe(1);
    expect(sandbox.disposedVerificationAttempts).toBe(1);
    expect(result.traceEvents).toContainEqual(expect.objectContaining({
      kind: "model.retry",
      data: expect.objectContaining({
        protocol: OMEGA_MODEL_RETRY_PROTOCOL,
        providerId: provider.id,
        attempt: 1,
        delayMs: expect.any(Number),
        reason: "fetch failed"
      })
    }));
  });

  it.each<[string, string[], NodeJS.ProcessEnv]>([
    ["--no-model-retry", ["--no-model-retry"], {}],
    ["OMEGA_MODEL_RETRY=off", ["--model-retries", "3"], { OMEGA_MODEL_RETRY: "off" }]
  ])("sends each request once with %s", async (_switch, flags, env) => {
    const provider = new FetchFailedThenCompleteProvider();
    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity", ...flags],
      env: { ...process.env, ...env },
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: alphaAgent,
      sandboxFactory: () => new RetrySandbox(),
      sandboxKind: "local"
    })).rejects.toThrow("fetch failed");
    expect(provider.rootRequests).toBe(1);
  });

  it("recovers from an explicit provider overload in the same alpha-parity controller run", async () => {
    const provider = new OverloadedThenCompleteProvider();
    const sandbox = new RetrySandbox();

    const result = await runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => sandbox,
      sandboxKind: "local"
    });

    expect(result.output.content).toBe("Completed after the provider overload.");
    expect(result.agentTaskResult).toBeUndefined();
    expect(result.alphaParityCompositionReference?.profileId).toBe("alpha-parity-v1");
    expect(result.traceEvents.filter((event) => event.kind === "run.started")).toHaveLength(1);
    expect(provider.rootRequests).toBe(2);
    expect(sandbox.verificationAttempts).toBe(1);
    expect(sandbox.disposedVerificationAttempts).toBe(1);
    expect(result.traceEvents).toContainEqual(expect.objectContaining({
      kind: "model.retry",
      data: expect.objectContaining({
        protocol: OMEGA_MODEL_RETRY_PROTOCOL,
        providerId: provider.id,
        attempt: 1,
        delayMs: expect.any(Number),
        reason: "Our servers are currently overloaded. Please try again later."
      })
    }));
  });

  it("does not retry non-transient provider auth errors", async () => {
    const provider = new AuthFailureProvider();

    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => new RetrySandbox(),
      sandboxKind: "local"
    })).rejects.toThrow("401 Unauthorized: invalid API key");

    expect(provider.rootRequests).toBe(1);
  });

  it.each([
    ["retryable:false", { retryable: false }],
    ["replaySafe:false", { replaySafe: false }],
    ["AbortError", { name: "AbortError" }],
    ["a non-request phase", { phase: "stream" }]
  ] as const)("does not retry a transient 503 carrying %s", async (_label, veto) => {
    const provider = new VetoedTransientProvider(veto);

    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => new RetrySandbox(),
      sandboxKind: "local"
    })).rejects.toThrow("503 Service Unavailable");

    expect(provider.rootRequests).toBe(1);
  });

  it.each([
    "retryable",
    "replaySafe",
    "phase",
    "name",
    "code"
  ] as const)("fails closed when transient retry field %s is unreadable", async (field) => {
    const accessorSecret = `UNREADABLE_${field.toUpperCase()}_SECRET_4e8b1d`;
    const provider = new ThrowingRetryFieldProvider(field, accessorSecret);
    let failure: unknown;

    try {
      await runCodeWorkerChatRuntime({
        args: ["--alpha-parity"],
        task: "Return a completion message.",
        sandboxRoot: "/workspace",
        provider,
        agent: { ...alphaAgent, model: provider.id },
        sandboxFactory: () => new RetrySandbox(),
        sandboxKind: "local"
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(CodeWorkerChatRuntimeError);
    const runtimeFailure = failure as CodeWorkerChatRuntimeError;
    expect(runtimeFailure.message).toBe("503 Service Unavailable");
    expect(runtimeFailure.message).not.toContain(accessorSecret);
    expect(JSON.stringify(runtimeFailure.traceEvents)).not.toContain(accessorSecret);
    expect(runtimeFailure.traceEvents.some((event) => event.kind === "model.retry")).toBe(false);
    expect(provider.rootRequests).toBe(1);
  });

  it.each([
    ["direct retryable:false", "direct", "retryable_false"],
    ["direct replaySafe:false", "direct", "replay_safe_false"],
    ["throwing retryable cause", "cause", "throwing_retryable"],
    ["throwing replaySafe aggregate member", "aggregate", "throwing_replay_safe"]
  ] as const)("does not retry function-valued transient failure: %s", async (_label, context, veto) => {
    const accessorSecret = `CALLABLE_${veto.toUpperCase()}_SECRET_9b3f24`;
    const provider = new FunctionValuedTransientProvider(context, veto, accessorSecret);
    let failure: unknown;

    try {
      await runCodeWorkerChatRuntime({
        args: ["--alpha-parity", "--model-retries", "1"],
        task: "Return a completion message.",
        sandboxRoot: "/workspace",
        provider,
        agent: { ...alphaAgent, model: provider.id },
        sandboxFactory: () => new RetrySandbox(),
        sandboxKind: "local"
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(CodeWorkerChatRuntimeError);
    const runtimeFailure = failure as CodeWorkerChatRuntimeError;
    expect(provider.rootRequests).toBe(1);
    expect(runtimeFailure.traceEvents.some((event) => event.kind === "model.retry")).toBe(false);
    expect(runtimeFailure.message).not.toContain(accessorSecret);
    expect(JSON.stringify(runtimeFailure.traceEvents)).not.toContain(accessorSecret);
  });

  it.each([
    ["retryable:false", { retryable: false }],
    ["replaySafe:false", { replaySafe: false }]
  ] as const)("does not retry a transient AggregateError with nested %s", async (_label, veto) => {
    const provider = new AggregateVetoedTransientProvider(veto);

    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => new RetrySandbox(),
      sandboxKind: "local"
    })).rejects.toThrow("503 Service Unavailable");

    expect(provider.rootRequests).toBe(1);
  });

  it("fails closed when aggregate traversal reaches its depth bound before a nested veto", async () => {
    const provider = new AggregateVetoedTransientProvider({ retryable: false }, 20);

    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => new RetrySandbox(),
      sandboxKind: "local"
    })).rejects.toThrow("503 Service Unavailable");

    expect(provider.rootRequests).toBe(1);
  });

  it("retries a replay-safe pre-header Codex TLS failure with no exposed cause", async () => {
    const provider = new CodexTlsThenCompleteProvider();
    const sandbox = new RetrySandbox();

    const result = await runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => sandbox,
      sandboxKind: "local"
    });

    expect(result.output.content).toBe("Completed after the Codex TLS retry.");
    expect(provider.rootRequests).toBe(2);
    expect(sandbox.verificationAttempts).toBe(1);
    expect(sandbox.disposedVerificationAttempts).toBe(1);
    expect(result.traceEvents).toContainEqual(expect.objectContaining({
      kind: "model.retry",
      data: expect.objectContaining({
        providerId: provider.id,
        attempt: 1,
        reason: "Codex request transport failed before response headers: TLS record integrity failure"
      })
    }));
  });

  it("does not replay a Codex request failure marked replaySafe:false", async () => {
    const provider = new UnsafeCodexTlsProvider();

    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => new RetrySandbox(),
      sandboxKind: "local"
    })).rejects.toThrow("TLS record integrity failure");

    expect(provider.rootRequests).toBe(1);
  });

  it("does not replay after a replay-safe Codex failure follows model-visible streamed output", async () => {
    const provider = new PartialOutputThenCodexTlsProvider();

    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Return a completion message.",
      sandboxRoot: "/workspace",
      provider,
      agent: { ...alphaAgent, model: provider.id },
      sandboxFactory: () => new RetrySandbox(),
      sandboxKind: "local"
    })).rejects.toThrow("TLS record integrity failure");

    expect(provider.rootRequests).toBe(1);
  });
});

class FetchFailedThenCompleteProvider implements ModelProvider {
  readonly id = "retry-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;
  verifierRequests = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isVerifierRequest(request)) {
      this.verifierRequests += 1;
      return { content: JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [],
        sizeLimits: [],
        requiredMechanisms: [],
        mechanismGroundings: [],
        examples: []
      }) };
    }

    this.rootRequests += 1;
    if (this.rootRequests === 1) {
      throw Object.assign(new Error("fetch failed"), { replaySafe: true });
    }
    return { content: "Completed after the transient provider failure." };
  }
}

class AuthFailureProvider implements ModelProvider {
  readonly id = "auth-failure-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;

  async generate(): Promise<ModelResponse> {
    this.rootRequests += 1;
    throw new Error("401 Unauthorized: invalid API key");
  }
}

class VetoedTransientProvider implements ModelProvider {
  readonly id = "vetoed-transient-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;

  constructor(private readonly veto: Readonly<Record<string, boolean | string>>) {}

  async generate(): Promise<ModelResponse> {
    this.rootRequests += 1;
    throw Object.assign(new Error("503 Service Unavailable"), this.veto);
  }
}

type ThrowingRetryField = "retryable" | "replaySafe" | "phase" | "name" | "code";

class ThrowingRetryFieldProvider implements ModelProvider {
  readonly id: string;
  readonly supports = ["text"] as const;
  rootRequests = 0;

  constructor(
    private readonly field: ThrowingRetryField,
    private readonly accessorSecret: string
  ) {
    this.id = `throwing-${field}-provider`;
  }

  async generate(): Promise<ModelResponse> {
    this.rootRequests += 1;
    const error = new Error("503 Service Unavailable");
    Object.defineProperties(error, {
      replaySafe: { configurable: true, value: true },
      retryable: { configurable: true, value: true },
      phase: { configurable: true, value: "request" },
      code: { configurable: true, value: "HTTP_503" }
    });
    Object.defineProperty(error, this.field, {
      configurable: true,
      get: () => {
        throw new Error(`unreadable retry field: ${this.accessorSecret}`);
      }
    });
    throw error;
  }
}

type FunctionFailureContext = "direct" | "cause" | "aggregate";
type FunctionFailureVeto =
  | "retryable_false"
  | "replay_safe_false"
  | "throwing_retryable"
  | "throwing_replay_safe";

class FunctionValuedTransientProvider implements ModelProvider {
  readonly id: string;
  readonly supports = ["text"] as const;
  rootRequests = 0;

  constructor(
    private readonly context: FunctionFailureContext,
    private readonly veto: FunctionFailureVeto,
    private readonly accessorSecret: string
  ) {
    this.id = `function-${context}-${veto}-provider`;
  }

  async generate(): Promise<ModelResponse> {
    this.rootRequests += 1;
    const callable = function callableTransientFailure(): void {};
    Object.defineProperties(callable, {
      message: { configurable: true, value: "503 Service Unavailable" },
      replaySafe: { configurable: true, value: true },
      retryable: { configurable: true, value: true },
      phase: { configurable: true, value: "request" },
      cause: { configurable: true, value: callable }
    });
    if (this.veto === "retryable_false") {
      Object.defineProperty(callable, "retryable", { configurable: true, value: false });
    } else if (this.veto === "replay_safe_false") {
      Object.defineProperty(callable, "replaySafe", { configurable: true, value: false });
    } else {
      const field = this.veto === "throwing_retryable" ? "retryable" : "replaySafe";
      Object.defineProperty(callable, field, {
        configurable: true,
        get: () => {
          throw new Error(`unreadable callable retry field: ${this.accessorSecret}`);
        }
      });
    }

    if (this.context === "direct") throw callable;
    if (this.context === "cause") {
      throw Object.assign(new Error("503 Service Unavailable"), {
        replaySafe: true,
        cause: callable
      });
    }
    const aggregate = Object.assign(new AggregateError([callable], "503 Service Unavailable"), {
      replaySafe: true
    });
    Object.defineProperty(aggregate, "cause", { value: aggregate });
    throw aggregate;
  }
}

class AggregateVetoedTransientProvider implements ModelProvider {
  readonly id = "aggregate-vetoed-transient-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;

  constructor(
    private readonly veto: Readonly<Record<string, boolean>>,
    private readonly nestedDepth = 0
  ) {}

  async generate(): Promise<ModelResponse> {
    this.rootRequests += 1;
    let member: Error = Object.assign(new Error("nested transport safety signal"), this.veto);
    for (let depth = 0; depth < this.nestedDepth; depth += 1) {
      member = new AggregateError([member], `nested aggregate ${depth}`);
    }
    const aggregate = new AggregateError([member], "503 Service Unavailable");
    throw Object.assign(aggregate, { cause: aggregate });
  }
}

class OverloadedThenCompleteProvider implements ModelProvider {
  readonly id = "overloaded-retry-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isVerifierRequest(request)) {
      return { content: JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [],
        sizeLimits: [],
        requiredMechanisms: [],
        mechanismGroundings: [],
        examples: []
      }) };
    }
    this.rootRequests += 1;
    if (this.rootRequests === 1) {
      throw new Error("Our servers are currently overloaded. Please try again later.");
    }
    return { content: "Completed after the provider overload." };
  }
}

class CodexTlsThenCompleteProvider implements ModelProvider {
  readonly id = "codex-tls-retry-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isVerifierRequest(request)) return verificationContractResponse();
    this.rootRequests += 1;
    if (this.rootRequests === 1) throw codexTlsRequestFailure({ replaySafe: true });
    return { content: "Completed after the Codex TLS retry." };
  }
}

class UnsafeCodexTlsProvider implements ModelProvider {
  readonly id = "unsafe-codex-tls-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isVerifierRequest(request)) return verificationContractResponse();
    this.rootRequests += 1;
    throw codexTlsRequestFailure({ replaySafe: false });
  }
}

class PartialOutputThenCodexTlsProvider implements ModelProvider {
  readonly id = "partial-codex-tls-provider";
  readonly supports = ["text"] as const;
  rootRequests = 0;

  async generate(): Promise<ModelResponse> {
    throw new Error("generate must not run when stream is available");
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isVerifierRequest(request)) {
      yield { kind: "model.stream.completed", response: verificationContractResponse() };
      return;
    }
    this.rootRequests += 1;
    yield { kind: "model.stream.delta", content: "partial model output" };
    throw codexTlsRequestFailure({ replaySafe: true });
  }
}

function codexTlsRequestFailure(input: { readonly replaySafe: boolean }): Error {
  return Object.assign(
    new Error("Codex request transport failed before response headers: TLS record integrity failure"),
    {
      code: "CODEX_TRANSPORT_REQUEST_FAILED",
      phase: "request",
      replaySafe: input.replaySafe,
      retryable: input.replaySafe
    }
  );
}

function verificationContractResponse(): ModelResponse {
  return { content: JSON.stringify({
    deliverables: [],
    statedCheck: null,
    properties: [],
    sizeLimits: [],
    requiredMechanisms: [],
    mechanismGroundings: [],
    examples: []
  }) };
}

function isVerifierRequest(request: ModelRequest): boolean {
  return request.messages.some(
    (message) => typeof message.content === "string" && message.content.includes("INDEPENDENT verification-contract extractor")
  );
}

class RetrySandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly files: Map<string, string>;
  verificationAttempts = 0;
  disposedVerificationAttempts = 0;

  constructor(
    files = new Map<string, string>(),
    private readonly attemptOwner?: RetrySandbox
  ) {
    this.files = files;
  }

  async run(): Promise<SandboxCommandResult> {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }

  async readFile(filePath: string): Promise<string> {
    return this.files.get(filePath) ?? "";
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }

  async beginExecutedVerificationAttempt() {
    const owner = this.attemptOwner ?? this;
    owner.verificationAttempts += 1;
    return {
      sandbox: new RetrySandbox(new Map(this.files), owner),
      workspaceRoot: "/workspace",
      dispose: async () => {
        owner.disposedVerificationAttempts += 1;
      }
    };
  }
}
