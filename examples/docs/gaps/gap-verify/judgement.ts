// Components "Verification": a model skeptic checks each final answer. It sees the task, the answer
// and what the run recorded; a concrete flaw sends the agent back to repair. A reply that only
// repeats the skeptic's own instructions is not a judgement: the run ends marked unverified.
import {
  createModelAdversarialVerifier,
  runAgent,
  tool,
  type AdversarialVerifyInput
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order's status.",
    inputSchema: { order: "string" },
    annotations: { readOnly: true },
    execute: ({ order }: { order: string }) => ({ order, status: "refunded" })
  });
  const seen: AdversarialVerifyInput[] = [];
  const skeptic = createModelAdversarialVerifier({ // (1)
    generate: async (prompt) => {
      const skepticAgent = { name: "Skeptic", instructions: "Find the flaw.", model };
      const reply = await runAgent(skepticAgent, prompt);
      return String(reply.content);
    }
  });
  const desk = { name: "Support desk", instructions: "Answer from lookup_order.", model };
  const result = await runAgent(
    { ...desk, tools: [lookupOrder] },
    "Cancel order A-7 and tell me its status.",
    {
      adversarialVerify: { // (2)
        verifier: { verify: (input) => (seen.push(input), skeptic.verify(input)) },
        maxRetries: 1
      }
    }
  );
  type Receipt = { status: string; capability?: string };
  const receipt = result.metadata?.adversarialVerification as Receipt;
  const [first] = seen; // (3)
  const calls = first!.toolCalls!.map((c) => `${c.name} readOnly=${c.readOnly} ok=${c.ok}`);
  const lines = [
    `answer:  ${String(result.content)}`,
    `receipt: ${receipt.status}${receipt.capability ? ` (${receipt.capability})` : ""}`,
    `checked: ${seen.length} answer(s); evidence starts "${first!.evidence!.split("\n")[0]}"`,
    `calls:   ${calls.join(", ")}`
  ];
  for (const line of lines) console.log(line);
  return { result, lines, seen };
}

if (process.argv[1] === import.meta.filename) await main();
