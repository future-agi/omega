// Verify the hash chain, and see what it catches: an edited or a removed event is reported with the
// position of the break. Reordered lines are the same log, and a cut at the end is not detected.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-chain-"))) {
  const filePath = join(dir, "events.jsonl");
  const log = createMemoryEventLog({ filePath });
  for (const text of ["one", "two", "three", "four"]) {
    log.append({ kind: "observe", scope, producer, content: { text } });
  }
  const lines = readFileSync(filePath, "utf8").trimEnd().split("\n");

  const copies: Record<string, string[]> = {
    intact: lines,
    edited: lines.map((line, i) => (i === 1 ? line.replace('"two"', '"TWO"') : line)),
    removed: lines.filter((_, i) => i !== 1),
    reordered: [lines[0]!, lines[2]!, lines[1]!, lines[3]!],
    truncated: lines.slice(0, 3)
  };
  for (const [name, copy] of Object.entries(copies)) {
    const copyPath = join(dir, `${name}.jsonl`);
    writeFileSync(copyPath, `${copy.join("\n")}\n`);
    const result = createMemoryEventLog({ filePath: copyPath }).verifyChain(); // (1)
    console.log(
      result.ok
        ? `${name}: ok (${result.checkedEvents} events)`
        : `${name}: broken at seq ${result.brokenAtSeq} (${result.reason})` // (2)
    );
  }
}

if (process.argv[1] === import.meta.filename) await main();
