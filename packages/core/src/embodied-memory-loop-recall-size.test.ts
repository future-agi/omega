import { describe, expect, it } from "vitest";
import { EmbodiedMemoryLoop } from "./embodied-memory-loop.js";
import { EMBODIED_RECALL_ENTRY_MAX_CHARS } from "./embodied-recall-entry.js";

describe("embodied recall size", () => {
  it("repeats a long earlier answer only in part", async () => {
    const loop = new EmbodiedMemoryLoop();
    const answer = Array.from(
      { length: 5_000 },
      (_, index) => `stub output line ${index} lorem ipsum`,
    ).join("\n");
    await loop.remember({
      content: `Turn 1 (terminal): ${answer}`,
      importance: 0.3,
      tags: ["turn"],
    });

    const block = await loop.recall("stub output line", 5);
    expect(block).toContain("[MEMORY CONTEXT");
    expect(block).toContain("stub output line 0");
    expect(block).not.toContain("stub output line 4999");
    expect(block).toContain("more characters not shown");
    expect(block.length).toBeLessThan(EMBODIED_RECALL_ENTRY_MAX_CHARS + 1_000);
  });

  it("keeps a short entry whole", async () => {
    const loop = new EmbodiedMemoryLoop();
    await loop.remember({
      content: "Turn 1 (terminal): the build passed on node 22",
      importance: 0.3,
      tags: ["turn"],
    });
    const block = await loop.recall("build passed node", 5);
    expect(block).toContain("the build passed on node 22");
    expect(block).not.toContain("not shown");
  });
});
