// The page's head check, run against three copies of one log: as it is, with its tail cut, and
// rewritten with every hash recomputed. verifyChain() passes all three; the recorded head does not.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/deploy/memory-operations/chain-head-drill.ts
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";
import { cutLastLines, rewriteAndReseal } from "./chain-damage.ts";
import { chainHead, checkAgainstHead, type ChainHead } from "./chain-head.ts";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-chain-head-"));
  try {
    const filePath = join(dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath });
    for (const text of ["one", "two", "three", "four"]) {
      log.append({ kind: "observe", scope, producer, content: { text } });
    }
    writeFileSync(join(dir, "head.json"), JSON.stringify(chainHead(log))); // kept off the host
    log.append({ kind: "observe", scope, producer, content: { text: "five" } });

    const head = JSON.parse(readFileSync(join(dir, "head.json"), "utf8")) as ChainHead;
    const copies = {
      "the log as it is": (path: string) => copyFileSync(filePath, path),
      "the last two lines cut": (path: string) => cutLastLines(filePath, path, 2),
      "an event edited and every hash recomputed": (path: string) => rewriteAndReseal(filePath, path, 1)
    };
    const results: Record<string, { verifyChain: boolean; againstHead: string }> = {};
    for (const [name, make] of Object.entries(copies)) {
      const copyPath = join(dir, `${Object.keys(results).length}.jsonl`);
      make(copyPath);
      const copy = createMemoryEventLog({ filePath: copyPath });
      results[name] = { verifyChain: copy.verifyChain().ok, againstHead: checkAgainstHead(copy, head) };
      const verified = copy.verifyChain().ok ? "ok" : "broken";
      console.log(`${name}: verifyChain ${verified}; ${results[name]!.againstHead}`);
    }
    return { head, results };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
