// seed mounts devices at construction (before any listener), nowIso stamps mountedAt, a mount input's
// health defaults to up, a duplicate id throws, and a filter matches every field it sets, exactly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeviceRegistry } from "@omega/core";
import { main } from "./devices.ts";

test("mount, seed and filters behave as the page says", async () => {
  assert.deepEqual(await main(), {
    models: ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6"],
    healthy: ["openai:gpt-4o-mini", "sandbox:local"],
    streaming: ["anthropic:claude-sonnet-4-6"],
    streamingAsText: [],
    mountedAt: "2026-09-01T09:00:00.000Z",
    duplicate: "Device 'sandbox:local' is already mounted (unmount it before re-mounting).",
    events: ["mount anthropic:claude-sonnet-4-6", "mount sandbox:local"]
  });
});

test("filter fields combine; attributes are copied; setHealth to the same value emits nothing", () => {
  const devices = createDeviceRegistry({ nowIso: () => "2026-09-01T09:00:00.000Z" });
  const attributes = { vendor: "openai" };
  devices.mount({ id: "m1", class: "model", name: "M1", attributes });
  attributes.vendor = "changed";
  assert.equal(devices.get("m1")?.attributes.vendor, "openai");
  devices.mount({ id: "m2", class: "model", name: "M2", health: "down" });
  assert.deepEqual(devices.list({ class: "model", health: "down" }).map((d) => d.id), ["m2"]);
  assert.deepEqual(devices.list({}).map((d) => d.id), ["m1", "m2"]);
  const kinds: string[] = [];
  devices.onChange((event) => kinds.push(`${event.kind}:${event.previousHealth ?? ""}`));
  devices.setHealth("m2", "down");
  devices.setHealth("m2", "up");
  assert.deepEqual(kinds, ["health:down"]);
  assert.throws(() => createDeviceRegistry({ seed: [{ id: "x", class: "tool", name: "X" }, { id: "x", class: "tool", name: "X" }] }), /already mounted/);
});
