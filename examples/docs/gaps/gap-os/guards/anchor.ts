// Anchor a log of your own: after each append, write a signed statement of the log's height and
// head hash beside it. A later check says whether the log still extends that statement, and an
// anchor someone edited no longer authenticates.
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditChainAnchorPath,
  auditChainExtendsAnchor,
  readAuditChainAnchor,
  writeAuditChainAnchor
} from "@omega/core";

type Entry = { id: string; event: string; previousHash: string | null; hash: string };

export async function main(key = randomBytes(32)) {
  const dir = await mkdtemp(join(tmpdir(), "omega-deploys-"));
  const log = join(dir, "deploys.jsonl");
  const read = async (): Promise<Entry[]> => {
    const lines = (await readFile(log, "utf8")).split("\n").filter(Boolean);
    return lines.map((line) => JSON.parse(line) as Entry);
  };
  try {
    await writeFile(log, "");
    let previousHash: string | null = null;
    const events = ["deploy web 2.4.0", "deploy web 2.5.0", "roll back web"];
    for (const [index, event] of events.entries()) {
      const id = `deploy-${index + 1}`;
      const line = `${previousHash}\n${id}\n${event}`;
      const hash: string = createHash("sha256").update(line).digest("hex");
      await appendFile(log, `${JSON.stringify({ id, event, previousHash, hash })}\n`);
      const height = { length: index + 1, headHash: hash, headEntryId: id };
      await writeAuditChainAnchor(log, key, height); // (1)
      previousHash = hash;
    }
    const check = async (label: string) => {
      const anchor = await readAuditChainAnchor(log, key); // (2)
      if (anchor.kind !== "verified") return console.log(`${label}: anchor ${anchor.kind}`);
      const extended = auditChainExtendsAnchor(await read(), anchor.anchor);
      console.log(`${label}: ${extended ? "extends the anchor" : "shorter than the anchor"}`);
    };
    await check("as written");
    const entries = await read();
    const kept = entries.slice(0, 2).map((entry) => `${JSON.stringify(entry)}\n`);
    await writeFile(log, kept.join("")); // (3)
    await check("newest entry removed");
    const anchorFile = auditChainAnchorPath(log);
    const anchor = JSON.parse(await readFile(anchorFile, "utf8")) as { length: number };
    await writeFile(anchorFile, JSON.stringify({ ...anchor, length: 2 })); // (4)
    await check("anchor edited to match");
    return { entries };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
