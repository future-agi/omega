// The Quickstart from npm page. Steps 3 and 4: Studio opens the one-file project, runs it, and picks up a changed rule.
// Run it on a real model: the three replacements the page names, stopped at the missing key.
// The project is copied to a folder outside the checkout. A checkout's Studio takes the library only as @omega/core, the
// name it has here, so the copy imports and links that name in place of the published @future-agi/omega-core.
// No key and no model call: the workflow answers with the echo model.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLI, freshDir, omega } from "../omega-cli.ts";

const CORE = fileURLToPath(new URL("../../../../packages/core", import.meta.url));

/** The reader's folder: workflow.ts, package.json and the installed library. */
function refundDesk(): { project: string; file: string } {
  const project = freshDir("omega-npm-quickstart-");
  const file = join(project, "workflow.ts");
  writeFileSync(
    file,
    readFileSync(new URL("./workflow.ts", import.meta.url), "utf8").replace(
      "@future-agi/omega-core",
      "@omega/core",
    ),
  );
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "refund-desk", type: "module", private: true }),
  );
  mkdirSync(join(project, "node_modules/@omega"), { recursive: true });
  symlinkSync(CORE, join(project, "node_modules/@omega/core"), "dir");
  return { project, file };
}

/** A new reader's environment: no OMEGA_ setting, no model key, no NODE_OPTIONS preload of the test runner (as in ../project-dev.test.ts). */
function readerEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && !/^OMEGA_(?!STORE_KEY$)|_API_KEY$|^NODE_OPTIONS$/.test(key))
      env[key] = value;
  return Object.assign(env, {
    HOME: home,
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_TELEMETRY: "0",
    OMEGA_FI_TRACING: "off",
    BROWSER: "none",
    NO_COLOR: "1",
  });
}

/** Resolves once `output()` matches, or fails with everything printed so far, at once when Studio has ended. */
async function printed(output: () => string, wanted: RegExp, ended: () => boolean): Promise<void> {
  for (
    const end = Date.now() + 90_000;
    Date.now() < end && !ended();
    await new Promise((resolve) => setTimeout(resolve, 100))
  ) {
    if (wanted.test(output())) return;
  }
  assert.fail(`omega dev never printed ${wanted}:\n${output()}`);
}

test("omega dev --workflow runs the refund desk, and a saved change of the rule changes the answer", {
  timeout: 240_000,
}, async (t) => {
  const { project, file } = refundDesk();
  const studio = spawn(
    process.execPath,
    [CLI, "dev", "--workflow", "workflow.ts", "--no-open", "--port", "0"],
    { cwd: project, env: readerEnv(project), stdio: ["ignore", "pipe", "pipe"] },
  );
  let text = "";
  for (const stream of [studio.stdout, studio.stderr])
    stream.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
  const exited = new Promise((resolve) => studio.once("exit", resolve));
  t.after(async () => {
    studio.kill("SIGTERM");
    await exited;
    rmSync(project, { recursive: true, force: true });
  });

  const ended = () => studio.exitCode !== null;
  await printed(() => text, /Entries: refunds \(1 of 1 ready\)/, ended);
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(text)?.[0];
  assert.ok(url !== undefined, text);
  const refund = (amount: number) =>
    omega(
      [
        "runs",
        "create",
        "--entry",
        "refunds",
        "--input",
        JSON.stringify({ order: "A-7", amount }),
        "--wait",
        "--server",
        url,
        "--token-file",
        ".omega/studio.key",
      ],
      { cwd: project },
    );
  const first = refund(120);
  assert.equal(first.stdout.trim(), "Echo: Order A-7: ask a person", first.stderr);

  writeFileSync(file, readFileSync(file, "utf8").replace("amount <= 100", "amount <= 500"));
  await printed(() => text, /Reloaded \(worker pid \d+\)/, ended);
  const second = refund(120);
  assert.equal(second.stdout.trim(), "Echo: Order A-7: pay now", second.stderr);
});

test("on a real model the run stops at the reply until the key is set, and the tool has decided by then", async (t) => {
  const { project, file } = refundDesk();
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const source = readFileSync(file, "utf8");
  const real = source
    .replace("EchoModelProvider,", "createProviderFromModel,")
    .replace('model: "echo"', 'model: "openai:gpt-6-luna"')
    .replace("new EchoModelProvider()", 'createProviderFromModel("openai:gpt-6-luna")');
  assert.doesNotMatch(real, /echo/i);
  writeFileSync(file, real);
  // In a process of its own: this runner blocks the network, and its refusal would come before Omega's word about the key.
  writeFileSync(
    join(project, "run.ts"),
    'import { app, workflow } from "./workflow.ts";\n' +
      'console.log(JSON.stringify(await app().runWorkflow(workflow, { order: "A-7", amount: 40 })));\n',
  );
  const child = spawnSync(process.execPath, ["run.ts"], {
    cwd: project,
    env: readerEnv(project),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const run = JSON.parse(child.stdout) as Awaited<
    ReturnType<ReturnType<typeof import("./workflow.ts").app>["runWorkflow"]>
  >;
  assert.equal(run.status, "failed");
  assert.match(
    JSON.stringify(run.output),
    /No API key for openai\. Set OPENAI_API_KEY and run again\./,
  );
  assert.deepEqual(
    run.steps.map((step) => `${step.nodeId} ${step.status}`),
    ["input succeeded", "check succeeded", "reply failed"],
  );
  assert.match(
    JSON.stringify(run.steps[1]?.output),
    /"content":\{"order":"A-7","decision":"pay now"\}/,
  );
});
