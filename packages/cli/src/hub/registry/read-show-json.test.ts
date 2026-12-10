// `omega hub show hub:... --json` prints exactly one JSON document on stdout, also when the version
// asked for is yanked or the reference moved: the yank warning and the move notice go into the
// document's `notices` instead of in front of it. Without --json the text is as before.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "../hub-command.js";
import { captureIo, tempHub } from "../hub-test-support.js";
import { FakeRegistry } from "./registry-test-server.js";
import { makeWritable } from "./verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A registry with `future-agi/first-agent@1.0.0` approved, and private XDG folders. */
async function setup() {
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-xdg-"));
  cleanups.push(() => {
    makeWritable(xdg);
    rmSync(xdg, { recursive: true, force: true });
    hub.cleanup();
  });
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifestPath = path.join(entryDir, "omega.hub.json");
  writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), version: "1.0.0" }, null, 2)}\n`);
  const approved = registry.approve(entryDir);
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache"), OMEGA_HUB_REGISTRY: registry.url };
  return { registry, hub, approved, env };
}

const YANKED = "Warning: hub:future-agi/first-agent@1.0.0 is yanked: a test yank. Use a newer version when there is one.";
const MOVED = "hub:future-agi/old-agent moved to hub:future-agi/first-agent; using the new reference.";

describe("omega hub show --json prints one JSON document", () => {
  it("puts the yank warning for an exact yanked version into the document", async () => {
    const { approved, hub, env } = await setup();
    approved.status = "yanked";
    const json = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["show", "hub:future-agi/first-agent@1.0.0", "--json"], json.io)).toBe(0);
    const body = JSON.parse(json.text());
    expect(body).toMatchObject({ schema: "omega-hub-registry-show/v1", version: { version: "1.0.0", status: "yanked", yankedReason: "a test yank" }, notices: [YANKED] });
    const human = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["show", "hub:future-agi/first-agent@1.0.0"], human.io)).toBe(0);
    expect(human.text().startsWith(`${YANKED}\n`)).toBe(true);
    expect(human.text()).toContain("Yanked: a test yank");
  });

  it("puts the move notice for a moved reference into the document", async () => {
    const { registry, hub, env } = await setup();
    registry.moves.set("future-agi/old-agent", "future-agi/first-agent");
    const json = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["show", "hub:future-agi/old-agent", "--json"], json.io)).toBe(0);
    const body = JSON.parse(json.text());
    expect(body).toMatchObject({ schema: "omega-hub-registry-show/v1", entry: { ref: "future-agi/first-agent" }, version: { version: "1.0.0", status: "approved" }, notices: [MOVED] });
    const human = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["show", "hub:future-agi/old-agent"], human.io)).toBe(0);
    expect(human.text().startsWith(`${MOVED}\n`)).toBe(true);
    expect(human.text()).toContain("omega hub add hub:future-agi/first-agent@1.0.0");
  });

  it("has no notices for an approved version that did not move", async () => {
    const { registry, hub, env } = await setup();
    const json = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["show", "hub:future-agi/first-agent", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.text())).toMatchObject({ schema: "omega-hub-registry-show/v1", registry: registry.url, version: { version: "1.0.0", status: "approved" }, notices: [] });
  });

  it("still says the reference moved when the version it asked for is then refused", async () => {
    const { registry, hub, env } = await setup();
    registry.moves.set("future-agi/old-agent", "future-agi/first-agent");
    const json = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["show", "hub:future-agi/old-agent@1.0.1", "--json"], json.io)).toBe(3);
    expect(json.text().startsWith(`${MOVED}\nhub:future-agi/first-agent@1.0.1 is not an approved version on the Hub at ${registry.url}.`)).toBe(true);
  });
});
