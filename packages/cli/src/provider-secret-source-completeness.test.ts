import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  maskKnownCredentialValues,
  maskModelRequestSecrets,
  resetKnownSecretValuesSourcesForTests,
  type AgentWorkflowRunOutput,
  type ModelRequest
} from "@omega/core";
import { registerStoredSecretValuesForProviders } from "./cli-main.js";
import { readStoredSecretValues } from "./connect/stored-secret-values.js";
import * as echoedValues from "./environment-variable-name.js";
import { ownField } from "./own-fields.js";
import { pendingWorkflowApprovals, workflowApprovalCommand } from "./workflow-approval-display.js";

// Exercise the actual registration bridge, substituting only the store I/O boundary. No private store is read.
vi.mock("./connect/stored-secret-values.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./connect/stored-secret-values.js")>();
  return { ...actual, readStoredSecretValues: vi.fn(() => ({ values: [], unreadable: false })) };
});

const marker = "[redacted]";
const omitted = ["synthetic", "omitted", "store-value"].join("-");
const held = ["synthetic", "known", "store-value"].join("-");
let savedEnvironment: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnvironment = process.env;
  process.env = Object.create(null) as NodeJS.ProcessEnv;
  resetKnownSecretValuesSourcesForTests();
  vi.mocked(readStoredSecretValues).mockReset().mockReturnValue({ values: [], unreadable: false });
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
  vi.restoreAllMocks();
  process.env = savedEnvironment;
});

function request(text: string): ModelRequest {
  return {
    agent: { id: "fixture-agent", name: "fixture-agent", instructions: "", model: "fixture-model" },
    tools: [], modalities: ["text"],
    messages: [
      { role: "system", content: text },
      { role: "assistant", content: "", toolCalls: [{ id: "fixture-call", name: "fixture-tool", arguments: {} }] },
      { role: "tool", name: "fixture-tool", toolCallId: "fixture-call", content: text }
    ]
  };
}
function captureProvider(): { provider: ChatCompletionsCompatibleProvider; body: () => string; calls: () => number } {
  let body = "";
  let calls = 0;
  const provider = new ChatCompletionsCompatibleProvider({
    id: "fixture-provider", model: "fixture-model", baseUrl: "https://provider.example.invalid/v1", apiKey: "synthetic-auth-placeholder",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const incoming = init === undefined ? undefined : ownField(init, "body");
      body = typeof incoming === "string" ? incoming : "";
      calls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch
  });
  return { provider, body: () => body, calls: () => calls };
}
function restoreProperty(target: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) Reflect.deleteProperty(target, key);
  else Object.defineProperty(target, key, descriptor);
}

describe("CLI provider source completeness", () => {
  it.each([0, 512])("S1 unreadable stored source count %i withholds omitted values before serialization", async (count) => {
    const values = Array.from({ length: count }, (_, index) => `synthetic-stored-value-${index}`);
    vi.mocked(readStoredSecretValues).mockReturnValue({ values, unreadable: true });
    registerStoredSecretValuesForProviders();
    registerStoredSecretValuesForProviders();
    expect(vi.mocked(readStoredSecretValues).mock.calls.length === 0, "registration must not read the store").toBe(true);
    const original = request(`quoted omitted value: '${omitted}'`);
    expect(JSON.stringify(original).includes(omitted), "unmasked fixture must contain the omitted value").toBe(true);
    const capture = captureProvider();
    await capture.provider.generate(original);
    expect(vi.mocked(readStoredSecretValues).mock.calls.length === 1, "stable registration must read once per provider request").toBe(true);
    expect(capture.calls() === 1 && capture.body().length > 0, "injected provider sink must receive a payload").toBe(true);
    expect(!capture.body().includes(omitted) && capture.body().includes(marker), "unreadable source must not leak an omitted value to provider JSON").toBe(true);
    const masked = maskModelRequestSecrets(original);
    expect(masked.messages[0]!.content === marker && masked.messages[2]!.content === marker, "system and tool content must be withheld wholesale").toBe(true);
  }, 5000);

  it("S2 an unexpected store-reader exception is propagated as whole-content withholding", async () => {
    vi.mocked(readStoredSecretValues).mockImplementation(() => { throw new Error(omitted); });
    registerStoredSecretValuesForProviders();
    expect(maskKnownCredentialValues(`quoted '${omitted}'`) === marker, "source exceptions must not be silently dropped").toBe(true);
    const capture = captureProvider();
    await capture.provider.generate(request(`quoted '${omitted}'`));
    expect(capture.calls() === 1 && !capture.body().includes(omitted) && capture.body().includes(marker), "source exception contents must not reach the provider sink").toBe(true);
  }, 5000);

  it("control a complete source masks known values without withholding ordinary context", () => {
    vi.mocked(readStoredSecretValues).mockReturnValue({ values: [held], unreadable: false });
    registerStoredSecretValuesForProviders();
    expect(maskKnownCredentialValues(`before ${held} after`) === `before ${marker} after`, "complete source must preserve ordinary masking").toBe(true);
    const ordinary = request("ordinary content");
    expect(maskModelRequestSecrets(ordinary) === ordinary, "unmatched complete content must retain request identity").toBe(true);
    vi.mocked(readStoredSecretValues).mockReturnValue({ values: [], unreadable: true });
    expect(maskKnownCredentialValues("ordinary content") === marker, "new incompleteness must be observed on the next call").toBe(true);
    vi.mocked(readStoredSecretValues).mockReturnValue({ values: [], unreadable: false });
    expect(maskKnownCredentialValues("ordinary content") === "ordinary content", "a later complete empty snapshot must restore ordinary content").toBe(true);
  });
});

describe("approval display prototype independence", () => {
  it("S6 later RegExp prototype mutations cannot change shell quoting", () => {
    // Isolate quoting from unrelated shape scanners: this seam receives the same already-masked operands.
    vi.spyOn(echoedValues, "maskEchoedValue").mockImplementation((value) => value);
    const run = "run one";
    const approval = "reviewer's home; sign-off";
    const read = "reviewer's $HOME";
    const store = "team's runs.json";
    const expected = `omega workflow approve "run one" --approval "reviewer's home; sign-off" --run-store "team's runs.json"`;
    const clean = workflowApprovalCommand(run, approval, store);
    const keys: PropertyKey[] = ["test", "exec", Symbol.replace, "global", "unicode", "source", "flags"];
    const descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(RegExp.prototype, key));
    let changed = "";
    let expanded = "";
    try {
      Object.defineProperty(RegExp.prototype, "test", { configurable: true, writable: true, value: () => true });
      Object.defineProperty(RegExp.prototype, "exec", { configurable: true, writable: true, value: () => null });
      Object.defineProperty(RegExp.prototype, Symbol.replace, { configurable: true, writable: true, value: (value: string) => value });
      Object.defineProperty(RegExp.prototype, "global", { configurable: true, get: () => false });
      Object.defineProperty(RegExp.prototype, "unicode", { configurable: true, get: () => false });
      Object.defineProperty(RegExp.prototype, "source", { configurable: true, get: () => ".*" });
      Object.defineProperty(RegExp.prototype, "flags", { configurable: true, get: () => "" });
      changed = workflowApprovalCommand(run, approval, store);
      expanded = workflowApprovalCommand(run, read, store);
    } finally { keys.forEach((key, index) => restoreProperty(RegExp.prototype, key, descriptors[index])); }
    expect(clean === expected && changed === expected, "approval quoting must retain apostrophes after mutation").toBe(true);
    expect(expanded.includes("$HOME"), "an id that a shell would expand must not stand in the command after mutation").toBe(false);
  });

  it("control safe arguments and mask-before-quote warning remain unchanged", () => {
    const mask = vi.spyOn(echoedValues, "maskEchoedValue").mockImplementation((value) => value === held ? marker : value);
    expect(workflowApprovalCommand("run-one", "ship", "runs.json") === "omega workflow approve run-one --approval ship --run-store runs.json", "portable literal arguments must remain unquoted").toBe(true);
    const command = workflowApprovalCommand(undefined, held);
    expect(command === "(replace [redacted] with the real values) omega workflow approve <runId> --approval \"[redacted]\"" && !command.includes(held), "masked operands must be quoted and accompanied by the fixed warning").toBe(true);
    expect(mask.mock.calls.length > 0, "approval command must invoke masking before quoting").toBe(true);
  });

  it("S5 optional approval JSON fields cannot be supplied by Object.prototype", () => {
    const run = {
      status: "waiting",
      checkpoints: [{ phase: "waiting", superstep: 3, nextNodeIds: ["gate"], state: { steps: [{ nodeId: "gate", waiting: { kind: "approval" } }] } }]
    } as unknown as AgentWorkflowRunOutput;
    const keys = ["superstep", "approvalId", "pending"] as const;
    const descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
    let records: readonly { readonly nodeId: string; readonly approvalId: string }[] = [];
    try {
      Object.defineProperty(Object.prototype, "superstep", { configurable: true, writable: true, value: -1 });
      Object.defineProperty(Object.prototype, "approvalId", { configurable: true, writable: true, value: "inherited-id" });
      Object.defineProperty(Object.prototype, "pending", { configurable: true, writable: true, value: [] });
      records = pendingWorkflowApprovals(run);
    } finally { keys.forEach((key, index) => restoreProperty(Object.prototype, key, descriptors[index])); }
    expect(records.length === 1 && records[0]!.nodeId === "gate" && records[0]!.approvalId === "gate", "optional approval fields must be read without inherited policy").toBe(true);
  });
});
