import { describe, expect, it } from "vitest";
import { createBedrockConverseFake } from "../test/bedrock-converse-fake.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createSpendBudgetLedger, type OmegaModelPrice } from "./spend-budget.js";
import type { Message, ModelRequest } from "./types.js";

const CLAUDE_ID = "anthropic.claude-sonnet-4-5-20250929-v1:0";
const CLAUDE_ARN = "arn:aws:bedrock:us-east-1:123:application-inference-profile/abc123";
const NOVA_ID = "amazon.nova-pro-v1:0";
const LLAMA_ID = "meta.llama3-2-3b-instruct-v1:0";
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const ENV = { AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId, AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey, AWS_REGION: "us-east-1" };
const NO_WRITE: OmegaModelPrice = { inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3 };
const usd = (value: number): number => value / 1_000_000;

const messages: Message[] = [
  { role: "system", content: "Be brief." },
  { role: "user", content: "Second question." }
];

function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "", model: "bedrock:x" } as ModelRequest["agent"],
    messages,
    tools: [],
    modalities: ["text"],
    maxOutputTokens: 1,
    ...extra
  };
}

const reply = (usage: Record<string, number>) => ({
  json: { output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage }
});

const make = (fake: { fetch: typeof fetch }, options: Record<string, unknown> = {}) =>
  createBedrockProvider({ model: CLAUDE_ID, env: ENV, readFile: async () => undefined, fetch: fake.fetch, ...options });

const ledgerFor = (provider: { id: string }, price: OmegaModelPrice) =>
  createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { [provider.id]: price } } });

describe("Bedrock cache-write pricing in a hard budget", () => {
  it("a default Bedrock Claude provider declares five-minute cache writes", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    expect(make(fake).cacheWriteTtl).toBe("5m");
    expect(make(fake, { model: CLAUDE_ARN }).cacheWriteTtl).toBe("5m");
  });

  it("a hard budget reserves input at 1.25x the input rate when the price has no cache-write rate", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    const provider = make(fake);
    const req = request();
    const inputTokens = provider.hardBudget.estimateInputTokens(req);
    const hold = await ledgerFor(provider, NO_WRITE).reserve(provider, req);
    expect(hold.reservedSpend.usd).toBeCloseTo(usd(inputTokens * 3.75 + 15), 12);
  });

  it("a hard budget settles reported cache writes at 1.25x the input rate when the price has no cache-write rate", async () => {
    const fake = createBedrockConverseFake({
      credentials: CREDENTIALS,
      replies: [reply({ inputTokens: 10, outputTokens: 1, totalTokens: 311, cacheWriteInputTokens: 300 })]
    });
    const provider = make(fake);
    const req = request();
    const ledger = ledgerFor(provider, NO_WRITE);
    const hold = await ledger.reserve(provider, req);
    const response = await provider.generate(req);
    const settled = await ledger.settle(hold, "completed", response.usage);
    expect(settled.chargedSpend.usd).toBeCloseTo(usd(10 * 3 + 300 * 3.75 + 15), 12);
  });

  it("a price with its own cache-write rate keeps it", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    const provider = make(fake);
    const req = request();
    const inputTokens = provider.hardBudget.estimateInputTokens(req);
    const hold = await ledgerFor(provider, { ...NO_WRITE, cacheWritePerMillionUsd: 4.5 }).reserve(provider, req);
    expect(hold.reservedSpend.usd).toBeCloseTo(usd(inputTokens * 4.5 + 15), 12);
  });

  it("Nova and Llama declare no cache lifetime and reserve at the input rate", async () => {
    for (const model of [NOVA_ID, LLAMA_ID]) {
      const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
      const provider = make(fake, { model });
      expect(provider.cacheWriteTtl).toBeUndefined();
      const req = request();
      const inputTokens = provider.hardBudget.estimateInputTokens(req);
      const hold = await ledgerFor(provider, NO_WRITE).reserve(provider, req);
      expect(hold.reservedSpend.usd).toBeCloseTo(usd(inputTokens * 3 + 15), 12);
    }
  });

  it("one-hour writes still reserve at twice the input rate", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    const provider = make(fake, { promptCacheTtl: "1h" });
    const req = request();
    const inputTokens = provider.hardBudget.estimateInputTokens(req);
    const hold = await ledgerFor(provider, NO_WRITE).reserve(provider, req);
    expect(hold.reservedSpend.usd).toBeCloseTo(usd(inputTokens * 6 + 15), 12);
  });
});
