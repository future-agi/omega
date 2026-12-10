// The kit module, run the way the CLI runs it: modelProviderKitCli loads the module, calls its default
// export with the arguments and environment, runs the kit, writes the files it is asked for, and exits
// 0 only when the provider is ready.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { modelProviderKitCli, runModelProviderKitExport } from "@omega/model-provider-adapter/cli";
import kit from "./kit.ts";
import { installStandIn, SERVICE_KEY } from "./stand-in.ts";

const MODULE = new URL("./kit.ts", import.meta.url).pathname;

function capture() {
  let text = "";
  return { stdout: { write: (chunk: string) => { text += chunk; } }, read: () => text };
}

test("run <module> --live --json: ready, exit 0, and the files it names", async (t) => {
  const service = installStandIn();
  const dir = mkdtempSync(join(tmpdir(), "omega-kit-"));
  t.after(() => {
    service.restore();
    rmSync(dir, { recursive: true, force: true });
  });
  const out = capture();
  const code = await modelProviderKitCli(
    ["run", MODULE, "--live", "--json", "--report-out", "report.json", "--proof-out", "proof.json"],
    { stdout: out.stdout, cwd: dir, env: { IN_HOUSE_API_KEY: SERVICE_KEY } }
  );
  assert.equal(code, 0);
  const printed = JSON.parse(out.read());
  assert.equal(printed.action, "model-provider-kit.run");
  assert.equal(printed.providerId, "in-house:support-7b");
  assert.equal(printed.status, "passed");
  assert.equal(printed.ready, true);
  assert.deepEqual(printed.files, { report: "report.json", proofReceipt: "proof.json" });
  assert.equal(JSON.parse(readFileSync(join(dir, "report.json"), "utf8")).status, "passed");
  assert.equal(readFileSync(join(dir, "proof.json"), "utf8").includes(SERVICE_KEY), false);
});

test("without --live the kit is not ready and the command exits 1, unless --allow-failed", async (t) => {
  const service = installStandIn();
  t.after(() => service.restore());
  const env = { IN_HOUSE_API_KEY: SERVICE_KEY };
  assert.equal(await modelProviderKitCli(["run", MODULE], { stdout: capture().stdout, env }), 1);
  assert.equal(await modelProviderKitCli(["run", MODULE, "--allow-failed"], { stdout: capture().stdout, env }), 0);
  const text = capture();
  await modelProviderKitCli(["run", MODULE], { stdout: text.stdout, env });
  assert.deepEqual(text.read().trim().split("\n"), ["Model provider kit: warning", "Provider: in-house:support-7b", "Ready: no"]);
});

test("the default export receives args and env; runModelProviderKitExport runs what it returns", async (t) => {
  const service = installStandIn();
  t.after(() => service.restore());
  const options = kit({ args: ["--live"], cwd: "/", env: { IN_HOUSE_API_KEY: SERVICE_KEY } });
  assert.equal(options.live, true);
  const result = await runModelProviderKitExport(kit, { args: [], cwd: "/", env: { IN_HOUSE_API_KEY: SERVICE_KEY } });
  assert.equal(result.status, "warning");
});

test("main runs the module through the CLI entry", async (t) => {
  process.env.IN_HOUSE_API_KEY = SERVICE_KEY;
  const service = installStandIn();
  const write = t.mock.method(process.stdout, "write", () => true);
  t.after(() => {
    service.restore();
    delete process.env.IN_HOUSE_API_KEY;
  });
  const { main } = await import("./kit.ts");
  assert.equal(await main(), 0);
  write.mock.restore();
});
