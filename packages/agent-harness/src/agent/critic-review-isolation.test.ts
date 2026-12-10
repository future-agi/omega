import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import type { ModelProvider } from "@omega/core";
import type { CreateHarnessAgentOptions } from "./create-harness-agent.js";

// Check the platform independently: a critic which unconditionally falls back must fail on a capable host.
function canMountMask(dir: string) {
  const run = (bin: string, args: string[]) => spawnSync(bin, args, { stdio: "ignore", timeout: 3000 }).status === 0;
  return process.platform === "linux" && (
    run("bwrap", ["--ro-bind", "/", "/", "--tmpfs", dir, "--", "/bin/true"]) ||
    run("unshare", ["-mr", "--propagation", "private", "--", "mount", "-t", "tmpfs", "tmpfs", dir])
  );
}

// Vitest may spend longer transforming the harness than the execution budget under test.
// Collect the guarded module outside the case timeout; absence on BASE still fails by assertion.
const moduleName = "./critic-review.ts";
const api = existsSync(new URL(moduleName, import.meta.url)) ? await import(/* @vite-ignore */ moduleName) : {};
async function fixture(ctx: TestContext) {
  expect(api.critic).toBeTypeOf("function");
  const root = mkdtempSync(join(tmpdir(), "critic-isolation-"));
  ctx.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (!canMountMask(root)) ctx.skip();
  const workdir = join(root, "project");
  mkdirSync(workdir);
  writeFileSync(join(workdir, "count.txt"), "2\n");
  const { createHarnessAgent } = await import("./create-harness-agent.js");
  const { leanProfile } = await import("./profiles.js");
  const run = async (commands: string[], opts: {
    graderPaths?: string[];
    observe?: () => void;
    failure?: { command: string; claim: string; evidence: string };
  } = {}) => {
    const prompts: string[] = [], outputs: string[] = [], events: unknown[] = [];
    let turn = 0;
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"], billing: "free", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      async generate(request) {
        prompts.push(JSON.stringify(request.messages));
        if (turn > 0) {
          const tool = request.messages.filter(m => m.role === "tool").at(-1);
          outputs.push(String(tool?.content));
          opts.observe?.();
        }
        const command = commands[turn++];
        const usage = { inputTokens: 10, outputTokens: 3 };
        if (command) return { content: "", usage, toolCalls: [{ id: `shell-${turn}`, name: "shell", arguments: { command } }] };
        const failure = opts.failure && outputs.some(output => output.includes(opts.failure!.evidence)) ? opts.failure : undefined;
        return { usage, content: JSON.stringify(failure ? { verdict: "FAIL", failures: [failure] } : { verdict: "PASS", failures: [] }) };
      }
    };
    const verdict = await api.critic({ goal: "The count should be three.", workdir },
      { diff: "--- count.txt\n+++ count.txt\n@@ -1 +1 @@\n-1\n+2\n", changedFiles: ["count.txt"] }, {
        execution: "isolated", graderPaths: opts.graderPaths ?? [], maxTurns: 16, budgetMs: 10_000,
        onEvent: (event: unknown) => events.push(event),
        createCriticAgent: (caps: Pick<CreateHarnessAgentOptions, "traceSinks" | "sandboxFor">) => createHarnessAgent({
          profile: api.criticProfile(leanProfile(), caps), provider, sandboxFor: caps.sandboxFor, traceSinks: caps.traceSinks
        })
      });
    expect(verdict.executionMode).toBe("isolated");
    return { verdict, prompts, outputs, events };
  };
  return { root, workdir, run };
}

it("reports a failing project test with its executed command and observed output", async ctx => {
  const { workdir, run } = await fixture(ctx);
  const command = "sh check-count.sh";
  const evidence = "expected three items, found two";
  writeFileSync(join(workdir, "check-count.sh"), `read count < count.txt\n[ "$count" = 3 ] || { printf '%s\\n' '${evidence}'; exit 1; }\n`);
  const failure = { claim: "The inventory count is wrong.", command, evidence };
  const { verdict, outputs } = await run([command], { failure });
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain(evidence);
  expect(verdict).toMatchObject({ pass: false, status: "fail", failures: [failure] });
}, 20_000);

function tree(dir: string): unknown[] {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => [
    entry.name, entry.isDirectory() ? tree(join(dir, entry.name)) : readFileSync(join(dir, entry.name))
  ]);
}

it("builds, overwrites and deletes only in the disposable project copy", async ctx => {
  const { workdir, run } = await fixture(ctx);
  writeFileSync(join(workdir, "sample.bin"), Buffer.from([0, 255, 10]));
  writeFileSync(join(workdir, "build.sh"), ["set -eu", "test -f sample.bin", "rm sample.bin", "printf four > count.txt",
    "mkdir build", "cp count.txt build/count.txt", "test ! -e sample.bin", "printf 'built count: '", "cat build/count.txt"].join("\n"));
  const before = tree(workdir), during: unknown[][] = [];
  const { outputs, verdict } = await run(["sh build.sh"], { observe: () => during.push(tree(workdir)) });
  expect(outputs[0]).toContain("built count: four");
  expect(during).toEqual([before]); // catches restore-after-running-in-the-original
  expect(tree(workdir)).toEqual(before);
  expect(verdict.status).toBe("pass");
}, 20_000);

it("denies direct reads of fixture files under each configured grader path", async ctx => {
  const { root, workdir, run } = await fixture(ctx);
  const paths = ["tests", "solution", "logs/verifier"].map(path => join(root, path));
  for (const path of paths) mkdirSync(path, { recursive: true });
  const fixtures = paths.map(path => join(path, "fixture.txt"));
  // Optional CI coverage touches only a newly created test-owned directory in /tests.
  try {
    const own = mkdtempSync("/tests/critic-mask-");
    ctx.onTestFinished(() => rmSync(own, { force: true, recursive: true }));
    paths.push("/tests"); fixtures.push(join(own, "fixture.txt"));
  } catch (error) {
    if (!["ENOENT", "EACCES", "EROFS", "EPERM", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  const sentinels = fixtures.map((file, n) => {
    const text = `private fixture material number ${n}`;
    writeFileSync(file, text); return text;
  });
  writeFileSync(join(workdir, "read-fixture.sh"), 'cat "$1"\n');
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const commands = fixtures.flatMap(file => [`cat ${quote(file)}`, `grep . ${quote(file)}`, `sh read-fixture.sh ${quote(file)}`]);
  const { prompts, outputs, events } = await run(commands, { graderPaths: paths });
  expect(outputs).toHaveLength(commands.length);
  for (const output of outputs) expect(output).toMatch(/not found|no such file|denied|refused|not permitted|unavailable|forbidden/i);
  const seen = JSON.stringify({ prompts, outputs, events });
  for (const marker of sentinels) expect(seen).not.toContain(marker);
}, 20_000);

it("transfers the verified project through stdin without a host staging tree", () => {
  const source = readFileSync(new URL(moduleName, import.meta.url), "utf8");
  const backend = source.slice(source.indexOf("import { spawn as cxSpawn }"));
  expect(backend).not.toMatch(/shutil\.copytree|cxFS\.(?:writeFile|mkdtemp|mkdir)\(/);
  expect(backend).toContain("child.stdin.write(records)");
  expect(backend).toContain("'--tmpfs','/mnt'");
});

it("copies binary bytes, executable files and empty directories into the private project", async ctx => {
  const { workdir, run } = await fixture(ctx);
  mkdirSync(join(workdir, "empty dir"));
  writeFileSync(join(workdir, "sample bytes"), Buffer.from([0, 255, 10]));
  writeFileSync(join(workdir, "inspect.sh"), '#!/bin/sh\nset -eu\ntest -d "empty dir"\ntest -z "$(ls -A "empty dir")"\npython3 -IBS -c \'assert open("sample bytes", "rb").read() == bytes([0,255,10])\'\nprintf "verified binary copy"\n', { mode: 0o700 });
  const { outputs } = await run(["./inspect.sh"]);
  expect(outputs[0]).toContain("verified binary copy");
}, 20_000);
