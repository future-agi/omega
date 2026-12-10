import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkQueue } from "./harness-os/process-queue/queue.js";

const run = (script: string, args: string[]) =>
  new Promise<string>((resolve, reject) => {
    const p = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", (c) => (c === 0 ? resolve(out) : reject(new Error(`exit ${c}`))));
  });

describe("file-backed work queue shared by real processes", () => {
  it("4 processes enqueueing the same keys produce exactly one item per key; 4 leasing workers never double-lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-wq-"));
    const file = join(dir, "work.jsonl");
    const dist = new URL("../dist/harness-os/process-queue/queue.js", import.meta.url).href;
    const script = join(dir, "w.mjs");
    writeFileSync(script, `import { createWorkQueue } from ${JSON.stringify(dist)};
const q = createWorkQueue({ filePath: process.argv[2] });
if (process.argv[3] === "enqueue") { for (let i = 0; i < 15; i++) q.enqueue({ idempotencyKey: "k" + i, kind: "t", payload: { i } }); console.log("done"); }
else { const got = []; for (;;) { const l = q.lease("w" + process.pid); if (!l) break; got.push(l.item.idempotencyKey); q.complete(l.leaseId); } console.log(JSON.stringify(got)); }`);
    await Promise.all([1, 2, 3, 4].map(() => run(script, [file, "enqueue"])));
    const q = createWorkQueue({ filePath: file });
    expect(q.list().length).toBe(15);
    expect(new Set(q.list().map((i) => i.idempotencyKey)).size).toBe(15);
    const results = await Promise.all([1, 2, 3, 4].map(() => run(script, [file, "lease"])));
    const all = results.flatMap((r) => JSON.parse(r) as string[]);
    expect(all.length).toBe(15);
    expect(new Set(all).size).toBe(15);
    expect(q.list({ state: "queued" }).length).toBe(0);
  }, 60_000);
});
