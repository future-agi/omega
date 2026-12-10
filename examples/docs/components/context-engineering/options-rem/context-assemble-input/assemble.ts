// ContextAssembleInput: what RuntimeContextManager.assemble needs to build one request's messages.
// A run calls assemble before every model call; a loop of your own calls it the same way.
import { RuntimeContextManager, type Message } from "@omega/core";

export const anchor = {
  systemPrompt: "Read the report page by page, then summarise it.",
  goal: "Summarise the quarterly report.",
  constraints: ["Quote page numbers."]
};

// The run's transcript: its system prompt, the question, then eight reads of about 70 tokens each.
const pages = [1, 2, 3, 4, 5, 6, 7, 8].flatMap((page): Message[] => [
  { role: "assistant", content: `Reading page ${page}.` },
  { role: "user", content: `Page ${page}: ${"revenue, costs and notes; ".repeat(10)}` }
]);
export const transcript: Message[] = [
  { role: "system", content: anchor.systemPrompt },
  { role: "user", content: "Summarise the quarterly report." },
  ...pages
];

export async function main() {
  const manager = new RuntimeContextManager({
    windowMax: 2_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000
    },
    keepRecent: 2
  });
  const input = { turn: 3, anchor, messages: transcript }; // (1)

  const plain = await manager.assemble(input);
  const recalled = await manager.assemble({
    ...input,
    recall: (query, k) => [`The report has 8 pages (looked up for "${query}", k=${k}).`] // (2)
  });
  const heavy = await manager.assemble({ ...input, promptOverheadTokens: 1_500 }); // (3)
  return { plain, recalled, heavy };
}

if (process.argv[1] === import.meta.filename) {
  const { plain, recalled, heavy } = await main();
  for (const [label, result] of Object.entries({ plain, recalled, heavy })) {
    const kept = result.turnMessages.length;
    console.log(`${label}: ${kept} messages, ${result.evictedCount} left out`);
  }
}
