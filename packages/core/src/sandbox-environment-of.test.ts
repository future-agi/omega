/** `LocalSandbox.environmentOf` says of a variable only what a command of that sandbox finds in it. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalSandbox, type LocalSandboxPolicy } from "./index.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-environment-")));
  for (const name of ["ONLY_HERE", "NAMED", "OPENAI_API_KEY"]) vi.stubEnv(name, `${name} here`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Each run gets a folder of its own for these. */
const TEMPORARY = ["TMPDIR", "TMP", "TEMP"];

it.each<[string, Partial<LocalSandboxPolicy>, string[]]>([
  ["the shortest one", {}, ["CALL"]],
  ["variables of the policy", { env: { OWN: "own" } }, ["CALL", "OWN"]],
  ["a variable that the policy names", { secretEnv: ["NAMED"] }, ["CALL", "NAMED"]],
  ["the one of this process", { inheritEnv: true }, ["CALL", "NAMED", "ONLY_HERE"]],
])("holds for %s", async (_title, policy, given) => {
  const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
  const said = sandbox.environmentOf({ env: { CALL: "call" } });
  const print = "process.stdout.write(JSON.stringify(process.env))";
  const args = ["-e", print];
  const run = await sandbox.run({ command: process.execPath, args, env: { CALL: "call" } });
  const found = JSON.parse(run.stdout) as Record<string, string>;
  for (const [name, value] of Object.entries(said))
    if (!TEMPORARY.includes(name)) expect([name, found[name]]).toEqual([name, value]);
  const own = ["CALL", "NAMED", "ONLY_HERE", "OPENAI_API_KEY", "OWN"];
  expect(own.filter((name) => said[name] !== undefined)).toEqual([...given].sort());
});
