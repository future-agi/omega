import { describe, expect, it } from "vitest";
import { screenHandoffHistory } from "./framework-handoff-pending.js";
import { redactSecretSpans, screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type JsonValue,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolDefinition
} from "./index.js";

// fi-security SECRET-SCANNER-AWS-SECRET-KEY-MISS, seen from core: the scanner redacted an AWS access key id and let the
// 40-character secret access key through every core surface that screens with it. The credentials are the AWS
// documented example pair (IAM docs).
const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const AWS_SECRET_LABEL = "[REDACTED:secret.aws-secret-access-key]";
const AWS_ID_LABEL = "[REDACTED:secret.aws-access-key-id]";

const PAIR_TEXTS: readonly string[] = [
  `use ${KEY_ID} with secret ${SECRET}`,
  `${KEY_ID} ${SECRET}`,
  `aws_secret_access_key=${SECRET}`,
  `AWS_SECRET_ACCESS_KEY: ${SECRET}`,
  `secret access key ${SECRET}`
];
const PAIR_JSON: JsonValue = { note: `{"accessKeyId":"${KEY_ID}","secretAccessKey":"${SECRET}"}` };

function holdsNeither(text: string): void {
  expect(text).not.toContain(KEY_ID);
  expect(text).not.toContain(SECRET);
}

describe("AWS secret access key pair: the tool-result screen", () => {
  it.each(PAIR_TEXTS)("screenToolResultSecrets masks the secret half of %s", (text) => {
    const screened = screenToolResultSecrets(text);
    expect(screened.redactions).toBeGreaterThan(0);
    expect(String(screened.value)).not.toContain(SECRET);
    expect(String(screened.value)).not.toContain(KEY_ID);
  });

  it("masks both halves, with their labels, in a text result and in text nested in an object", () => {
    const text = String(screenToolResultSecrets(`use ${KEY_ID} with secret ${SECRET}`).value);
    expect(text).toBe(`use ${AWS_ID_LABEL} with secret ${AWS_SECRET_LABEL}`);
    holdsNeither(JSON.stringify(screenToolResultSecrets(PAIR_JSON).value));
    holdsNeither(JSON.stringify(screenToolResultSecrets({ accessKeyId: KEY_ID, secretAccessKey: SECRET }).value));
  });

  it("leaves a bare 40-character hash or base64 run in a result alone", () => {
    const sha1 = "da39a3ee5e6b4b0d3255bfef95601890afd80709";
    expect(screenToolResultSecrets(`commit ${sha1} fixed it`).value).toBe(`commit ${sha1} fixed it`);
    expect(screenToolResultSecrets(`${SECRET}`).value).toBe(SECRET);
  });
});

describe("AWS secret access key pair: the MCP reason path", () => {
  // The reason an MCP approval is denied with reaches the model as text. It is screened with the tool-result screen
  // (redactSecretSpans is what the error and reason surfaces call over scanSecretsAndPii).
  it.each(PAIR_TEXTS)("a reason that quotes %s holds neither half once screened", (quoted) => {
    const reason = `Remote MCP server aws-tools denied the call: ${quoted}`;
    holdsNeither(redactSecretSpans(reason));
    holdsNeither(String(screenToolResultSecrets(reason).value));
  });
});

describe("AWS secret access key pair: the handoff record", () => {
  it("screenHandoffHistory masks both halves in a tool message", () => {
    const history: Message[] = [
      { role: "user", content: "rotate the key" },
      { role: "tool", name: "lookup", toolCallId: "call_1", content: `use ${KEY_ID} with secret ${SECRET}` } as Message
    ];
    const saved = screenHandoffHistory(history);
    holdsNeither(JSON.stringify(saved));
    expect(JSON.stringify(saved)).toContain(AWS_SECRET_LABEL);
    expect(JSON.stringify(saved)).toContain(AWS_ID_LABEL);
  });
});

describe("AWS secret access key pair: a run's model-bound text and trace", () => {
  class OneToolCallProvider implements ModelProvider {
    readonly id = "one-tool-call";
    readonly supports = ["text"] as const;
    readonly requests: ModelRequest[] = [];
    async generate(request: ModelRequest): Promise<ModelResponse> {
      this.requests.push(request);
      return this.requests.length === 1
        ? { content: "Looking it up.", toolCalls: [{ id: "call_1", name: "lookup", arguments: {} }] }
        : { content: "Done." };
    }
  }
  const agent: AgentSpec = { id: "looker", name: "Looker", instructions: "Call lookup.", model: "one-tool-call", tools: ["lookup"] };

  it("a tool result holding the pair reaches neither the model nor the trace, with the labels present", async () => {
    const provider = new OneToolCallProvider();
    const trace = new InMemoryTraceSink();
    const tool: ToolDefinition = defineTool({
      name: "lookup",
      description: "Look something up.",
      inputSchema: { type: "object", properties: {}, required: [] },
      annotations: { readOnly: true },
      execute: () => `use ${KEY_ID} with secret ${SECRET}`
    } as ToolDefinition);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
      trace,
      redactToolResultSecrets: true
    });

    await runtime.run(agent, { input: "go" });

    const modelBound = JSON.stringify(provider.requests.at(-1)?.messages);
    holdsNeither(modelBound);
    expect(modelBound).toContain(AWS_SECRET_LABEL);
    expect(modelBound).toContain(AWS_ID_LABEL);
    holdsNeither(JSON.stringify(trace.events.filter((event) => event.kind !== "tool.finished")));
  });
});
