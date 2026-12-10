// The forge keeps a library of the tools it adopted, and shows the code writer the earlier tools
// most like a new gap, so a new tool can follow a proven one. `embedder` decides what "like" means.
import type { MemoryEmbedder } from "@omega/memory";
import { RuntimeToolForge, type IterativeCodegenPort } from "@omega/core";

const TOPICS = ["latency", "percentile", "byte", "size", "date", "week"];
export const topicEmbedder: MemoryEmbedder = { // (1)
  embed: (text) => TOPICS.map((topic) => (text.toLowerCase().includes(topic) ? 1 : 0.01))
};

export const peersSeen: string[][] = [];
const writer: IterativeCodegenPort = {
  generate: (gap, peers) => {
    peersSeen.push(peers.map((peer) => peer.toolName)); // (2)
    return {
      code: `function ${gap.capability}(input) { return { value: input.x }; }`,
      description: gap.reason,
      tests: [{ name: "echo", input: { x: 1 }, assertion: "equals", expected: { value: 1 } }],
      inputSchema: { x: { type: "number" } }
    };
  }
};

export async function main() {
  const lines: string[] = [];
  for (const [label, embedder] of [["default", undefined], ["topic", topicEmbedder]] as const) {
    peersSeen.length = 0;
    const forge = new RuntimeToolForge({ codegen: writer, ...(embedder ? { embedder } : {}) });
    const gaps = [
      { capability: "human_bytes", reason: "Format a byte count as KB, MB or GB.", turn: 1 },
      { capability: "p95_latency", reason: "The p95 of latency samples.", turn: 2 },
      { capability: "p99_latency", reason: "The 99th percentile of response times in ms.", turn: 3 }
    ];
    for (const gap of gaps) await forge.forge(gap);
    lines.push(`${label} embedder: p99_latency's writer saw ${peersSeen[2]!.join(", ")}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
