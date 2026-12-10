// `replyPromotion`: when the top result is a question, the record written right after it (the
// reply) is placed second.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const turns = [
    "Sam: What is the office wifi password?",
    "Lee: The password is taped under the router.",
    "The office wifi was upgraded last spring.",
    "Office wifi outages go to the IT channel."
  ];
  for (const content of turns) { // (1)
    await store.put({ scope: "session", sessionId: "chat-7", content, tags: [], importance: 0.5 });
  }
  const ranked: Record<string, string[]> = {};
  for (const replyPromotion of [false, true]) {
    const results = await store.search({
      text: "office wifi password",
      scopes: ["session"],
      sessionId: "chat-7",
      retrieval: { mode: "hybrid", strategy: "off", replyPromotion } // (2)
    });
    const label = `replyPromotion: ${replyPromotion}`;
    ranked[label] = results.map((result) => {
      const reply = result.reply ? "  (reply)" : ""; // (3)
      return `${result.score.toFixed(2)}  ${result.record.content}${reply}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
