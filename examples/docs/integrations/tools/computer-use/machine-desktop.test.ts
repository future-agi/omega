// "Computer use": the machine desktop example. The keyless checks name the teardown each provider really has; the live run needs Docker and the desktop image.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContainerSandboxProvider, createMachineExecSandboxProvider } from "@omega/core";
import { createE2BSandboxProvider } from "@omega/sandbox-hosted-provider";
import { startFakeE2B } from "@omega/sandbox-hosted-provider/testing";
import { main } from "./machine-desktop.ts";
import { main as advanced } from "./machine-desktop-advanced.ts";

const here = (name: string) => new URL(name, import.meta.url);
assert.equal(typeof main, "function");
assert.equal(typeof advanced, "function");
const example = readFileSync(here("./machine-desktop-advanced.ts"), "utf8");
const helperExample = readFileSync(here("./machine-desktop.ts"), "utf8");
const docs = readFileSync(new URL("../../../../../docs/public-docs/integrations/tools/computer-use-options.md", import.meta.url), "utf8");
const subsection = docs.slice(docs.indexOf("## A desktop over the machine-exec provider"));

test("the example tears down with the names its providers have", async () => {
  // The machine-exec provider has no close(): the workspace goes with destroyWorkspace, the machine with the pool's release.
  const machine = createMachineExecSandboxProvider({ machine: { providerRef: "omega-machine-check" } });
  assert.equal(typeof machine.destroyWorkspace, "function");
  assert.equal((machine as { close?: unknown }).close, undefined);
  const container = createContainerSandboxProvider({ image: "omega-computer-use:local" });
  assert.equal((container as { close?: unknown }).close, undefined);
  const fake = await startFakeE2B();
  try {
    const hosted = createE2BSandboxProvider({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
    assert.equal(typeof hosted.close, "function");
    await hosted.close();
  } finally {
    await fake.close();
  }
  assert.match(example, /\.destroyWorkspace\(/);
  assert.match(example, /pool\.release\(/);
  assert.doesNotMatch(example, /provider\.close\(|machine\.close\(/);
  assert.doesNotMatch(example, /\.(?:dispose|teardown|shutdown|destroy)\(/);
});

test("the docs subsection shows the same teardown and the exact imports", () => {
  assert.ok(subsection.length > 0, "the docs have the machine-exec subsection");
  assert.match(subsection, /destroyWorkspace/);
  assert.match(subsection, /pool\.release/);
  assert.doesNotMatch(subsection, /(?:provider|machine)\.close\(/);
  for (const name of ["createCommandMachineDriver", "createMachineExecSandboxProvider", "createMachineJsonlStore", "createWarmMachinePool", "sandboxExecFromProvider", "SandboxComputerDesktop"]) assert.match(subsection, new RegExp(name));
  assert.match(subsection, /OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND/);
});

test("the script a new user copies is about ten lines and holds no pool, driver or provisioner setup", () => {
  const code = helperExample.split("\n").filter((line) => line.trim() !== "" && !line.trim().startsWith("//"));
  assert.ok(code.length <= 14, `the example is ${code.length} lines`);
  assert.match(helperExample, /createMachineDesktop\(/);
  assert.match(helperExample, /await close\(\)/);
  assert.doesNotMatch(helperExample, /createWarmMachinePool|createCommandMachineDriver|docker-machine\.mjs|OMEGA_MACHINE_DOCKER/);
  assert.match(subsection, /createMachineDesktop/);
  assert.match(subsection, /Build it with: sh docker\/computer-use\/build\.sh <image>/);
});
