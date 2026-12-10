// The Learning path page's CLI cheatsheet: every command in its fence, run in order on a fresh
// scaffold with the offline echo model, no key and a fresh HOME.
import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { freshDir, omega } from "../../../omega-cli.ts";

test("init, validate, run, eval, memory put and search, chat and doctor all succeed offline", (t) => {
  const home = freshDir("omega-cheatsheet-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ok = (args: string[], cwd: string, input?: string) => {
    const run = omega(args, { cwd, home, ...(input !== undefined ? { input } : {}) });
    assert.equal(run.status, 0, `omega ${args.join(" ")}: ${run.stderr}`);
    return run.stdout;
  };

  ok(["init", "greeter", "--sandbox", "local"], home);
  const project = join(home, "greeter");
  assert.equal(ok(["validate", "--spec", "omega.agent.json"], project).trim(), "AgentSpec valid: omega.agent.json");
  assert.equal(ok(["run", "--spec", "omega.agent.json", "--input", "hello"], project).trim(), "Echo: hello");
  assert.match(ok(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"], project), /Result: passed/);

  const fact = "Invoices above 50,000 USD need two signatures";
  assert.match(
    ok(["memory", "put", "--content", fact, "--importance", "0.8", "--workspace-id", "acme"], project),
    /stored \(workspace\)/
  );
  const found = ok(["memory", "search", "--query", "invoices signatures", "--workspace-id", "acme"], project);
  assert.match(found, new RegExp(fact));

  // The turn is the JSON line with `turn`; other JSON lines (such as config warnings) may come first.
  const chat = ok(["chat", "--backend", "echo", "--json"], project, "hello\n");
  const lines = chat.trim().split("\n").map((line) => JSON.parse(line) as { turn?: number; content?: string });
  assert.equal(lines.find((line) => line.turn === 1)?.content, "Echo: hello", chat);
  assert.match(ok(["doctor"], project), /omega doctor/);
  assert.ok(readdirSync(join(project, ".omega")).includes("memory.json"));
});
