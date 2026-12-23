import { describe, expect, it } from "vitest";
import { runExecutableContractVerification } from "./contract-verifier.js";
import { ingestMemoryConversation, InMemoryMemoryStore } from "./index.js";
import {
  conversationFactWriterFromProvider,
  factResolveExtractorFromProvider,
} from "./memory-extraction-provider.js";
import { modelModerationClient } from "./moderation-middleware.js";
import {
  createModelPreWriteAuthorizer,
  createPolicyCompletenessVerifier,
} from "./pre-write-verify.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type ModelProvider,
  type ModelRequest,
} from "./types.js";

// Omega's own model calls set an output cap. A route that takes none (a ChatGPT sign-in, for example) refuses a capped
// request, so the built-in cap is left out there. A cap the caller chose is sent, and refused by the route.
const CAPPED = "capped request refused before dispatch";

function route(
  answer: string,
  kind: "takes caps" | "takes none" | "a chain with a route that takes none",
) {
  const caps: Array<number | undefined> = [];
  const provider: ModelProvider = {
    id: "route",
    generate: async (request: ModelRequest) => {
      caps.push(request.maxOutputTokens);
      if (kind !== "takes caps" && request.maxOutputTokens !== undefined) throw new Error(CAPPED);
      return { content: answer };
    },
    ...(kind === "takes none" ? { honorsMaxOutputTokens: false } : {}),
  };
  if (kind !== "a chain with a route that takes none") return { provider, caps };
  const member: ModelProvider = {
    id: "member",
    generate: provider.generate,
    honorsMaxOutputTokens: false,
  };
  const chain: ModelProvider = {
    ...provider,
    id: "chain",
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => {
      map(member);
      return chain;
    },
  };
  return { provider: chain, caps };
}

const tool = {
  name: "write_file",
  description: "Write a file",
  inputSchema: { type: "object" },
  annotations: { readOnly: false, destructive: true },
  execute: async () => "ok",
};

/** Each helper call: what it answers when the model was reached, and what it answers when the call failed. */
const calls: ReadonlyArray<{
  readonly name: string;
  readonly answer: string;
  readonly builtIn: number;
  readonly run: (provider: ModelProvider, cap?: number) => Promise<unknown>;
  readonly reached: unknown;
  readonly takesCap: boolean;
}> = [
  {
    name: "the contract verifier",
    answer: "CONTRACT_VERDICT: PASS",
    builtIn: 16_384,
    takesCap: true,
    run: async (provider, cap) =>
      (
        await runExecutableContractVerification({
          specification: "Write a.txt",
          claimedSummary: "Done",
          provider,
          sandbox: {} as never,
          ...(cap !== undefined ? { maxOutputTokens: cap } : {}),
        })
      ).verdict,
    reached: "pass",
  },
  {
    name: "the check before a write",
    answer: "BLOCK: not asked for",
    builtIn: 4_096,
    takesCap: true,
    run: async (provider, cap) =>
      (
        await createModelPreWriteAuthorizer({
          provider,
          ...(cap !== undefined ? { maxOutputTokens: cap } : {}),
        }).authorize({
          toolName: "write_file",
          toolCallId: "c1",
          tool: tool as never,
          arguments: { path: "a.txt" },
          context: { sessionId: "s", runId: "r", agentId: "a", traceId: "t", turn: 1 } as never,
        })
      ).allowed,
    reached: false,
  },
  {
    name: "the policy completeness check",
    answer: "REFUTE: the second file was not written",
    builtIn: 4_096,
    takesCap: true,
    run: async (provider, cap) =>
      (
        await createPolicyCompletenessVerifier({
          provider,
          systemInstructions: "Do all of it.",
          ...(cap !== undefined ? { maxOutputTokens: cap } : {}),
        }).verify({
          task: "Write both files",
          claimedSolution: "I wrote both files.",
          toolCalls: [{ name: "write_file", mutating: true, ok: true }],
        } as never)
      ).accept,
    reached: false,
  },
  {
    name: "the moderation judge",
    answer: '{"flagged":true,"categories":[]}',
    builtIn: 512,
    takesCap: false,
    run: async (provider) =>
      await modelModerationClient({ model: provider })
        .moderate(["text"])
        .then(
          (all) => all[0]?.flagged,
          () => "failed",
        ),
    reached: true,
  },
];

describe("Omega's own output caps", () => {
  for (const call of calls) {
    it(`${call.name} sends its cap to a route that takes one`, async () => {
      const { provider, caps } = route(call.answer, "takes caps");
      expect(await call.run(provider)).toEqual(call.reached);
      expect(caps).toEqual([call.builtIn]);
    });

    for (const kind of ["takes none", "a chain with a route that takes none"] as const) {
      it(`${call.name} leaves its cap out: ${kind}`, async () => {
        const { provider, caps } = route(call.answer, kind);
        expect(await call.run(provider)).toEqual(call.reached);
        expect(caps).toEqual([undefined]);
      });
    }

    it.runIf(call.takesCap)(`${call.name} never drops a cap the caller chose`, async () => {
      const { provider, caps } = route(call.answer, "takes none");
      expect(await call.run(provider, 2_000)).not.toEqual(call.reached);
      expect(caps[0]).toBe(2_000);
    });
  }

  it("the fact writers leave their cap out, and send one the caller chose", async () => {
    const chosen = (cap?: number) => (cap === undefined ? {} : { maxOutputTokens: cap });
    const writers: ReadonlyArray<(provider: ModelProvider, cap?: number) => Promise<unknown>> = [
      (provider, cap) =>
        ingestMemoryConversation(
          {
            conversationId: "c",
            sessionId: "s",
            binding: { scope: "session", sessionId: "b" },
            participants: [{ id: "u", name: "Ari" }],
            turns: [
              { turnId: "t", turnIndex: 0, speaker: "u", role: "user", content: "I prefer tea." },
            ],
          },
          {
            store: new InMemoryMemoryStore({ embedder: null }),
            factWriter: conversationFactWriterFromProvider(provider, chosen(cap)),
          },
        ),
      async (provider, cap) =>
        await factResolveExtractorFromProvider(
          provider,
          chosen(cap),
        )({
          query: "What does Ari drink?",
          records: [
            {
              id: "m1",
              content: "Ari prefers tea.",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
    ];
    for (const write of writers) {
      const seen: Array<readonly (number | undefined)[]> = [];
      for (const [kind, cap] of [
        ["takes caps", undefined],
        ["takes none", undefined],
        ["takes none", 300],
      ] as const) {
        const { provider, caps } = route('{"facts":[],"claims":[]}', kind);
        await write(provider, cap).catch(() => undefined);
        seen.push([...new Set(caps)]);
      }
      expect(seen[0]?.[0]).toBeGreaterThan(0);
      expect(seen.slice(1)).toEqual([[undefined], [300]]);
    }
  });
});
