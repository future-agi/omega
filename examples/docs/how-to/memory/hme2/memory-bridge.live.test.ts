// Serve memory over HTTP, live: the page's own commands. It starts the bridge exactly as the page
// does (a real process on 127.0.0.1:8787), sends the page's two curl requests, and stops it.
//
//   OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/memory/hme2/memory-bridge.live.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { REPO_ROOT, liveSkip, runCommandAsync } from "../../../_shared/live-command.ts";

test("start the bridge, then curl put and search as alice", { skip: liveSkip() }, async (t) => {
  const bridge = spawn("node", ["--import", "tsx", "examples/docs/how-to/memory/hme2/memory-bridge.ts"], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => bridge.kill());
  let printed = "";
  bridge.stdout.on("data", (chunk: Buffer) => (printed += chunk.toString("utf8")));
  let up = false;
  for (let i = 0; i < 100 && !up; i += 1) {
    up = await fetch("http://127.0.0.1:8787/memory/list?scope=user").then(() => true, () => false);
    if (!up) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(up, "the bridge listens on 8787");
  process.stdout.write(`$ node --import tsx examples/docs/how-to/memory/hme2/memory-bridge.ts\n${printed}`);
  assert.match(printed, /^memory bridge on http:\/\/127\.0\.0\.1:8787$/m);
  const put = await runCommandAsync("curl", ["-s", "http://127.0.0.1:8787/memory/put", "-H", "Authorization: Bearer alice-token", "-d", '{"scope": "user", "content": "Alice prefers dark mode."}']);
  const search = await runCommandAsync("curl", ["-s", "http://127.0.0.1:8787/memory/search", "-H", "Authorization: Bearer alice-token", "-d", '{"scope": "user", "query": "dark mode"}']);
  const id = (JSON.parse(put.stdout) as { id: string }).id;
  assert.ok(id);
  const results = (JSON.parse(search.stdout) as { results: { id: string; content: string }[] }).results;
  assert.deepEqual(results.map((r) => [r.id, r.content]), [[id, "Alice prefers dark mode."]]);
  assert.ok((results[0] as { score?: number }).score! > 0, "the match is scored");
});
