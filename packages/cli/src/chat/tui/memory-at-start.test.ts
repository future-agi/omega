import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import { collector } from "./settle-fixture.test-helper.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function controllerFor(args: readonly string[]) {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-memory-at-start-"));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const memory = new InMemoryMemoryStore();
  const controller = createLiveTuiController({
    io: { memory, workspace, env: { HOME: workspace, OMEGA_HOME: path.join(workspace, "home") } },
    args: ["--no-society-auto", "--no-learning", ...args],
    workspaceRoot: workspace,
  });
  cleanups.push(() => controller.shutdown?.());
  return controller;
}

describe("a memory command sent while the full screen starts", () => {
  it("is done once the memory is open", async () => {
    const controller = controllerFor(["--backend", "echo"]);
    const started = controller.start(collector().handlers);
    const seen = controller.inspectProjectMemory!();
    const saved = await controller.rememberUserFact!("the build uses pnpm");
    expect(saved).toMatchObject({ ok: true, content: "the build uses pnpm" });
    expect(await seen).not.toContain("isn't available");
    expect(await controller.searchProjectMemory!("pnpm")).toContain("the build uses pnpm");
    expect(await controller.previewForgetUserFact!("pnpm")).toHaveLength(1);
    await started;
  });

  it("does not wait for a chat that is closed", async () => {
    const controller = controllerFor(["--backend", "echo"]);
    const saved = controller.rememberUserFact!("the build uses pnpm");
    await controller.shutdown?.();
    expect(await saved).toMatchObject({ ok: false });
  });
});
